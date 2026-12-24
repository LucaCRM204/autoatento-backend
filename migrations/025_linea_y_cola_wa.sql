-- ============================================
-- MIGRACIÓN 025 — Líneas de prueba de WhatsApp y cola de envíos
-- wa_lineas: un bot de prueba que corre en una PC avisa acá cada pocos segundos si su línea está conectada.
-- wa_cola:   lo que la ficha manda por esa línea (a una PC no se entra desde internet: el bot lo busca acá).
-- Los bots del servidor no las usan. Solo agrega dos tablas; no cambia datos. Idempotente.
-- Para volver atrás:
--   DROP TABLE wa_cola; DROP TABLE wa_lineas;
--   DELETE FROM schema_migrations WHERE version = '025_linea_y_cola_wa';
-- ============================================
CREATE TABLE IF NOT EXISTS wa_lineas (
  linea VARCHAR(50) NOT NULL PRIMARY KEY,
  conectada TINYINT(1) NOT NULL DEFAULT 0,
  latido DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wa_cola (
  id INT AUTO_INCREMENT PRIMARY KEY,
  linea VARCHAR(50) NOT NULL,
  cuerpo JSON NOT NULL,
  estado ENUM('pendiente','enviando','enviado','error','vencido') NOT NULL DEFAULT 'pendiente',
  error VARCHAR(255) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_wa_cola (linea, estado, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
