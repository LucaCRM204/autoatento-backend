-- ============================================
-- MIGRACIÓN 017 — Llamador IA: llamadas con IA para recuperar leads fríos
--   ll_campanias     campañas (objetivo, guion, voz, número saliente, simultáneas, reintentos, horario)
--   ll_contactos     a quién se llama en cada campaña (teléfono normalizado +54 9, contexto, intentos)
--   ll_llamadas      registro de TODAS las llamadas salientes (número, fecha, hora, duración, resultado),
--                    con resumen, transcripción, puntaje y referencia a la grabación del proveedor
--   ll_no_llamar     lista interna "no me llamen más" de la cuenta (nunca se vuelve a llamar)
--   ll_registro_nollame  números del Registro Nacional No Llame (Ley 26.951) que subió la cuenta
--   ll_ajustes       configuración de la cuenta (clave -> JSON): horario, retención de grabaciones,
--                    fecha del archivo del Registro No Llame
-- Solo crea tablas nuevas: no toca nada de lo existente. Idempotente.
-- Para volver atrás:
--   DROP TABLE ll_llamadas, ll_contactos, ll_campanias, ll_no_llamar, ll_registro_nollame, ll_ajustes;
--   DELETE FROM schema_migrations WHERE version = '017_llamador';
-- ============================================

CREATE TABLE IF NOT EXISTS ll_ajustes (
  clave VARCHAR(40) NOT NULL PRIMARY KEY,
  valor JSON NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ll_campanias (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre VARCHAR(120) NOT NULL,
  objetivo VARCHAR(20) NOT NULL DEFAULT 'reactivar',          -- reactivar | agendar | recuperar_venta | renovar
  estado VARCHAR(12) NOT NULL DEFAULT 'borrador',             -- borrador | activa | pausada | terminada
  pausa_motivo VARCHAR(200) NULL,
  guion TEXT NULL,                                            -- NULL = se arma solo con el negocio y el objetivo
  detalle_objetivo VARCHAR(500) NULL,                         -- qué ofrecer / a qué invitar (texto del cliente)
  voz VARCHAR(80) NULL,
  numero_saliente VARCHAR(20) NULL,
  simultaneas TINYINT NOT NULL DEFAULT 1,
  max_intentos TINYINT NOT NULL DEFAULT 3,
  max_duracion_seg SMALLINT NOT NULL DEFAULT 240,
  contestador VARCHAR(10) NOT NULL DEFAULT 'cortar',          -- cortar | mensaje
  mensaje_contestador VARCHAR(300) NULL,
  transferir_a VARCHAR(20) NULL,                              -- número del negocio para pasar la llamada en vivo
  vendedor_id INT NULL,                                       -- a quién van las tareas (NULL = el asignado del lead o el dueño)
  horario JSON NULL,                                          -- {semana:{desde,hasta}, sabado:{desde,hasta}|null} dentro del rango legal
  propios_confirmado_por INT NULL,                            -- quién confirmó que la base es de leads propios
  propios_confirmado_at DATETIME NULL,
  proveedor VARCHAR(20) NULL,
  proveedor_agente VARCHAR(120) NULL,                         -- id del agente en el proveedor (se arma al activar)
  proveedor_llm VARCHAR(120) NULL,
  proveedor_firma CHAR(64) NULL,                              -- hash de lo que se mandó al proveedor (para re-sincronizar si cambia)
  created_by INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ll_campanias_estado (estado)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ll_contactos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  campania_id INT NOT NULL,
  nombre VARCHAR(120) NULL,
  telefono VARCHAR(20) NOT NULL,                              -- 549XXXXXXXXXX (solo dígitos)
  contexto JSON NULL,                                         -- {consulta, cuando, con_quien, notas, ...}
  lead_id INT NULL,
  estado VARCHAR(12) NOT NULL DEFAULT 'pendiente',            -- pendiente | llamando | terminado | excluido
  excluido_motivo VARCHAR(40) NULL,                           -- no_llame | no_llamar | manual | error
  intentos TINYINT NOT NULL DEFAULT 0,
  franjas JSON NULL,                                          -- franjas horarias ya usadas (["manana","tarde"])
  proximo_at DATETIME NULL,
  ultimo_at DATETIME NULL,
  resultado VARCHAR(20) NULL,
  volver_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ll_contacto (campania_id, telefono),
  INDEX idx_ll_contactos_cola (campania_id, estado, proximo_at),
  INDEX idx_ll_contactos_tel (telefono)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ll_llamadas (
  id INT AUTO_INCREMENT PRIMARY KEY,
  campania_id INT NULL,
  contacto_id INT NULL,
  intento TINYINT NOT NULL DEFAULT 1,
  proveedor VARCHAR(20) NOT NULL,
  proveedor_id VARCHAR(120) NULL,
  telefono VARCHAR(20) NOT NULL,
  desde_numero VARCHAR(20) NULL,
  estado VARCHAR(12) NOT NULL DEFAULT 'iniciando',            -- iniciando | en_curso | terminada | error
  inicio DATETIME NULL,
  fin DATETIME NULL,
  duracion_seg INT NULL,
  resultado VARCHAR(20) NULL,                                 -- interesado | agendo | volver_a_llamar | no_interesado | no_llamar | numero_equivocado | no_atendio | contestador | error
  motivo_corte VARCHAR(60) NULL,
  resumen TEXT NULL,
  transcripcion MEDIUMTEXT NULL,
  puntaje TINYINT NULL,                                       -- interés 0-100
  volver_at DATETIME NULL,
  acepta_whatsapp TINYINT(1) NOT NULL DEFAULT 0,
  transferida TINYINT(1) NOT NULL DEFAULT 0,
  alertas JSON NULL,                                          -- ["monto_no_cargado: $ 9.999", ...]
  tiene_grabacion TINYINT(1) NOT NULL DEFAULT 0,
  grabacion_borrada_at DATETIME NULL,
  costo_usd DECIMAL(10,4) NULL,
  costo_real TINYINT(1) NOT NULL DEFAULT 0,                   -- 1 = lo informó el proveedor; 0 = estimado
  es_prueba TINYINT(1) NOT NULL DEFAULT 0,
  lead_id INT NULL,
  procesada_at DATETIME NULL,                                 -- resultado ya aplicado al CRM (idempotencia)
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ll_llamada_prov (proveedor, proveedor_id),
  INDEX idx_ll_llamadas_campania (campania_id, created_at),
  INDEX idx_ll_llamadas_estado (estado, created_at),
  INDEX idx_ll_llamadas_tel (telefono)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ll_no_llamar (
  telefono VARCHAR(20) NOT NULL PRIMARY KEY,
  origen VARCHAR(20) NOT NULL DEFAULT 'manual',              -- llamada | manual | importado
  llamada_id INT NULL,
  nota VARCHAR(200) NULL,
  por INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ll_registro_nollame (
  telefono VARCHAR(20) NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
