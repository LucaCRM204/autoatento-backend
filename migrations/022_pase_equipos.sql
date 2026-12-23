-- ============================================
-- MIGRACIÓN 022 — Pase de equipos (panel superadmin)
--   pase_mapa   qué fila del CRM viejo es qué fila de este CRM (los ids cambian: varios CRMs viejos
--               pueden ir al mismo CRM nuevo). Sirve para repetir el pase sin duplicar y para deshacerlo.
--     pase_id       pase (tabla "pases" de la base de control) que la trajo
--     creado        1 = la creó el pase (se borra al deshacer); 0 = ya existía y se unificó (no se toca)
--     huella        cómo quedó el lead al pasar: si alguien lo cambió acá, repetir el pase no lo pisa
-- Solo agrega una tabla. Idempotente.
-- Para volver atrás: DROP TABLE pase_mapa; DELETE FROM schema_migrations WHERE version = '022_pase_equipos';
-- ============================================
CREATE TABLE IF NOT EXISTS pase_mapa (
  origen VARCHAR(40) NOT NULL,
  tabla VARCHAR(40) NOT NULL,
  origen_id VARCHAR(40) NOT NULL,
  destino_id BIGINT NULL,
  destino_clave VARCHAR(40) NULL,
  pase_id INT NOT NULL,
  creado TINYINT(1) NOT NULL DEFAULT 1,
  huella CHAR(40) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (origen, tabla, origen_id),
  KEY idx_pase_mapa_pase (pase_id, tabla, destino_id),
  KEY idx_pase_mapa_destino (tabla, destino_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
