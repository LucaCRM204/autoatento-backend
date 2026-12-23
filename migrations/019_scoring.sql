-- ============================================
-- MIGRACIÓN 019 — Scoring de ventas (venta → autorización → scoring → pagos)
-- Mismo modelo que usan hoy ALRA, Pergamino y GoldPlan (ventas_scoring, scoring_notas,
-- scoring_alertas, scoring_mensajes), con la unión de las columnas de los tres para que la
-- migración de cada CRM sea 1:1 (mismos ids). Los ENUM de los CRMs viejos pasan a VARCHAR.
--   scoring_archivos   PDF/imagen de la venta guardado en la base (si no hay Cloudinary).
-- También ajusta los permisos de scoring de los roles de sistema que nadie tocó todavía:
--   scoring: ver, crear (cargar venta), aprobar (autorizar como supervisor), editar (tomar y
--   avanzar), reasignar (jefe de scoring: cualquier estado), eliminar.
--   scoring_pagos: ver, editar (seña, finalizada, cargada al concesionario y montos).
-- Solo agrega tablas y completa permisos; no borra ni cambia datos. Idempotente.
-- Para volver atrás:
--   DROP TABLE scoring_archivos, scoring_mensajes, scoring_alertas, scoring_notas, ventas_scoring;
--   DELETE FROM schema_migrations WHERE version = '019_scoring';
--   (los permisos de roles se pueden dejar: el código anterior los ignora)
-- ============================================

CREATE TABLE IF NOT EXISTS ventas_scoring (
  id INT AUTO_INCREMENT PRIMARY KEY,
  lead_id INT NOT NULL,
  vendedor_id INT NULL,
  supervisor_id INT NULL,
  scoring_user_id INT NULL,
  cobranza_user_id INT NULL,
  estado VARCHAR(40) NOT NULL DEFAULT 'pendiente_supervisor',
  fecha_venta DATE NULL,
  tipo_venta VARCHAR(60) NULL,
  pdf_url VARCHAR(500) NULL,
  notas_vendedor TEXT NULL,
  motivo_rechazo TEXT NULL,
  pv VARCHAR(100) NULL,
  medio_pago VARCHAR(60) NULL,
  monto_total DECIMAL(14,2) NULL,
  monto_seña DECIMAL(14,2) NULL,
  notas_scoring TEXT NULL,
  notas_cobranza TEXT NULL,
  autorizado_por INT NULL,
  autorizado_at DATETIME NULL,
  asignada_at DATETIME NULL,
  tomada_scoring_at DATETIME NULL,
  observada_at DATETIME NULL,
  observada_por INT NULL,
  resuelta_at DATETIME NULL,
  resuelta_por INT NULL,
  rechazado_por INT NULL,
  rechazado_at DATETIME NULL,
  scoring_resuelto_at DATETIME NULL,
  scoring_completado_at DATETIME NULL,
  cobrado_at DATETIME NULL,
  cobranza_completada_at DATETIME NULL,
  finalizado_at DATETIME NULL,
  cargado_concesionario_at DATETIME NULL,
  cargada_concesionario_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_vs_lead (lead_id),
  INDEX idx_vs_estado (estado),
  INDEX idx_vs_vendedor (vendedor_id),
  INDEX idx_vs_supervisor (supervisor_id),
  INDEX idx_vs_scoring_user (scoring_user_id),
  INDEX idx_vs_created (created_at),
  CONSTRAINT fk_vs_lead FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  CONSTRAINT fk_vs_vendedor FOREIGN KEY (vendedor_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_vs_supervisor FOREIGN KEY (supervisor_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_vs_scoring FOREIGN KEY (scoring_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scoring_notas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  venta_id INT NOT NULL,
  user_id INT NULL,
  tipo VARCHAR(40) NOT NULL DEFAULT 'sistema',
  estado_anterior VARCHAR(50) NULL,
  estado_nuevo VARCHAR(50) NULL,
  mensaje TEXT NULL,
  visible_para TEXT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sn_venta (venta_id),
  CONSTRAINT fk_sn_venta FOREIGN KEY (venta_id) REFERENCES ventas_scoring(id) ON DELETE CASCADE,
  CONSTRAINT fk_sn_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scoring_alertas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  venta_id INT NOT NULL,
  user_id INT NULL COMMENT 'NULL = para todo el equipo de scoring',
  tipo VARCHAR(40) NOT NULL,
  mensaje TEXT NOT NULL,
  leida TINYINT(1) DEFAULT 0,
  leida_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sa_user (user_id, leida),
  INDEX idx_sa_venta (venta_id),
  CONSTRAINT fk_sa_venta FOREIGN KEY (venta_id) REFERENCES ventas_scoring(id) ON DELETE CASCADE,
  CONSTRAINT fk_sa_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scoring_mensajes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  venta_id INT NOT NULL,
  remitente_id INT NULL,
  destinatario_id INT NULL,
  mensaje TEXT NOT NULL,
  tipo VARCHAR(40) NULL,
  leido TINYINT(1) DEFAULT 0,
  leido_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sm_venta (venta_id),
  INDEX idx_sm_destinatario (destinatario_id, leido),
  CONSTRAINT fk_sm_venta FOREIGN KEY (venta_id) REFERENCES ventas_scoring(id) ON DELETE CASCADE,
  CONSTRAINT fk_sm_remitente FOREIGN KEY (remitente_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_sm_destinatario FOREIGN KEY (destinatario_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scoring_archivos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  venta_id INT NULL,
  token CHAR(32) NOT NULL,
  nombre VARCHAR(200) NULL,
  mime VARCHAR(100) NOT NULL,
  tamano INT NOT NULL,
  datos LONGBLOB NOT NULL,
  subido_por INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_sarch_token (token),
  INDEX idx_sarch_venta (venta_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Permisos de scoring de los roles de sistema (solo si siguen como venían de la 018)
UPDATE roles SET permisos = JSON_SET(permisos, '$.scoring', JSON_ARRAY('ver','crear','editar','eliminar','reasignar','aprobar'), '$.scoring_pagos', JSON_ARRAY('ver','editar'))
 WHERE id IN (1, 2) AND JSON_EXTRACT(permisos, '$.scoring') = JSON_ARRAY('ver','crear','editar','aprobar');
UPDATE roles SET permisos = JSON_SET(permisos, '$.scoring', JSON_ARRAY('ver','crear','aprobar'))
 WHERE id IN (3, 4) AND JSON_EXTRACT(permisos, '$.scoring') = JSON_ARRAY('ver');
UPDATE roles SET permisos = JSON_SET(permisos, '$.scoring', JSON_ARRAY('ver','crear'))
 WHERE id = 5 AND JSON_EXTRACT(permisos, '$.scoring') IS NULL AND JSON_EXTRACT(permisos, '$.leads') = JSON_ARRAY('ver','crear','editar');
UPDATE roles SET permisos = JSON_SET(permisos, '$.scoring', JSON_ARRAY('ver','editar'))
 WHERE id = 6 AND JSON_EXTRACT(permisos, '$.scoring') = JSON_ARRAY('ver','crear','editar','aprobar');
UPDATE roles SET permisos = JSON_SET(permisos, '$.scoring', JSON_ARRAY('ver'), '$.scoring_pagos', JSON_ARRAY('ver','editar'))
 WHERE id = 7 AND JSON_EXTRACT(permisos, '$.scoring') IS NULL AND JSON_EXTRACT(permisos, '$.scoring_pagos') IS NULL;
