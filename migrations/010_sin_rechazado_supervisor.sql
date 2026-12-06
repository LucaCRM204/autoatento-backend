-- ============================================
-- MIGRACIÓN 010 — Se retira la etapa "Rechazado por supervisor"
-- Era del flujo de scoring, que ya no existe. Los leads que quedaron en esa
-- etapa pasan a "perdido" (cierre perdido, está en todos los rubros).
--
-- Reversible: antes de moverlos se guarda cada lead y su etapa anterior en
-- migracion_010_rechazados. No se borra nada. Para volver atrás:
--   UPDATE leads l JOIN migracion_010_rechazados m ON m.lead_id = l.id
--      SET l.estado = m.estado_anterior
--    WHERE l.estado = 'perdido';
-- Idempotente: si se corre de nuevo no encuentra leads en esa etapa.
-- ============================================

CREATE TABLE IF NOT EXISTS migracion_010_rechazados (
  lead_id INT NOT NULL PRIMARY KEY,
  estado_anterior VARCHAR(50) NOT NULL,
  movido_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO migracion_010_rechazados (lead_id, estado_anterior)
SELECT id, estado FROM leads WHERE estado = 'rechazado_supervisor';

INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_name)
SELECT id, 'cambio', 'Estado', 'rechazado_supervisor', 'perdido', 'Sistema (se retiró la etapa)'
  FROM leads WHERE estado = 'rechazado_supervisor';

UPDATE leads SET estado = 'perdido' WHERE estado = 'rechazado_supervisor';
