-- ============================================
-- MIGRACIÓN 023 — Números de WhatsApp sin usuario (bots de los CRMs que pasan)
-- Los bots de Pergamino y GoldPlan guardan en wa_sessions números que no son de un usuario (id 9000 en
-- adelante) y los atan a un equipo con gerencia_id. La clave foránea de wa_sessions.id a users.id lo impedía.
-- Solo saca esa clave; no cambia datos. Idempotente.
-- Para volver atrás (si no hay números sin usuario):
--   ALTER TABLE wa_sessions ADD CONSTRAINT wa_sessions_ibfk_1 FOREIGN KEY (id) REFERENCES users(id) ON DELETE CASCADE;
--   DELETE FROM schema_migrations WHERE version = '023_sesiones_bots';
-- ============================================
SET @fk = (SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'wa_sessions' AND COLUMN_NAME = 'id' AND REFERENCED_TABLE_NAME = 'users' LIMIT 1);
SET @sql = IF(@fk IS NULL, 'DO 0', CONCAT('ALTER TABLE wa_sessions DROP FOREIGN KEY `', @fk, '`'));
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;
