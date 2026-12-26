-- ============================================
-- MIGRACIÓN 026 — Dirección de cada chat de WhatsApp
-- WhatsApp entrega chats con un identificador interno (…@lid) y rechaza lo que se manda al teléfono.
-- El bot anota acá con qué dirección llegó cada cliente (últimos 10 dígitos) para contestarle por la misma.
-- Solo agrega una tabla; no cambia datos. Idempotente.
-- Para volver atrás:
--   DROP TABLE wa_chats;
--   DELETE FROM schema_migrations WHERE version = '026_direccion_chat_wa';
-- ============================================
CREATE TABLE IF NOT EXISTS wa_chats (
  phone CHAR(10) NOT NULL PRIMARY KEY,
  jid VARCHAR(80) NOT NULL,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
