-- ============================================
-- MIGRACIÓN 011 — De dónde vino cada lead
-- lead_origen: canal (anuncio de Meta a WhatsApp, formulario de Meta, web,
-- WhatsApp directo, manual, importado), datos del anuncio (campaña, conjunto,
-- anuncio, título, texto, imagen o video, link), UTM, fbclid, gclid y lo que
-- vino del formulario. Una fila por lead, se guarda la primera vez.
-- lead_origen_media: copia propia de la imagen del anuncio (las URLs de Meta
-- vencen).
-- Solo agrega tablas nuevas (no toca las existentes). Idempotente.
-- Para volver atrás: DROP TABLE lead_origen_pendiente; DROP TABLE lead_origen_media; DROP TABLE lead_origen;
-- ============================================

CREATE TABLE IF NOT EXISTS lead_origen (
  lead_id INT NOT NULL PRIMARY KEY,
  canal VARCHAR(30) NOT NULL,
  ad_id VARCHAR(64) NULL,
  ad_name VARCHAR(255) NULL,
  adset_id VARCHAR(64) NULL,
  adset_name VARCHAR(255) NULL,
  campaign_id VARCHAR(64) NULL,
  campaign_name VARCHAR(255) NULL,
  form_id VARCHAR(64) NULL,
  form_name VARCHAR(255) NULL,
  leadgen_id VARCHAR(64) NULL,
  page_id VARCHAR(64) NULL,
  titulo VARCHAR(500) NULL,
  texto TEXT NULL,
  media_type VARCHAR(20) NULL,
  media_url TEXT NULL,
  thumbnail_url TEXT NULL,
  source_url TEXT NULL,
  ctwa_clid VARCHAR(255) NULL,
  utm_source VARCHAR(255) NULL,
  utm_medium VARCHAR(255) NULL,
  utm_campaign VARCHAR(255) NULL,
  utm_content VARCHAR(255) NULL,
  utm_term VARCHAR(255) NULL,
  fbclid VARCHAR(500) NULL,
  gclid VARCHAR(500) NULL,
  landing_url TEXT NULL,
  referrer TEXT NULL,
  formulario JSON NULL,
  ejemplo TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE,
  INDEX idx_origen_canal (canal),
  INDEX idx_origen_campaign (campaign_name),
  INDEX idx_origen_ad (ad_id),
  UNIQUE KEY uq_origen_leadgen (leadgen_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS lead_origen_media (
  lead_id INT NOT NULL PRIMARY KEY,
  mime VARCHAR(60) NOT NULL,
  datos MEDIUMBLOB NOT NULL,
  bytes INT NOT NULL DEFAULT 0,
  origen_url TEXT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Anuncio de Click-to-WhatsApp que llegó antes que el lead (el bot lo ve en el
-- primer mensaje y el lead se crea después). Se aplica al crear el lead.
CREATE TABLE IF NOT EXISTS lead_origen_pendiente (
  clave VARCHAR(20) NOT NULL PRIMARY KEY,
  datos JSON NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
