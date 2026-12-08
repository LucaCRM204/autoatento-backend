-- ============================================
-- MIGRACIÓN 016 — Atiendex: agenda de turnos y recepcionista de WhatsApp
--   ag_ajustes             configuración de la agenda y del bot recepcionista (clave -> JSON)
--   ag_profesionales       quién atiende (con horario propio, color y Google Calendar opcional)
--   ag_horarios            franjas por día de la semana de cada profesional (0 = domingo)
--   ag_bloqueos            vacaciones, ausencias y cierres (profesional_id NULL = todo el negocio)
--   ag_servicios           duración, precio, tiempo entre turnos, indicaciones previas, seña y "volvé"
--   ag_servicio_profesional qué profesionales hacen cada servicio
--   ag_clientes            clientes del negocio (solo datos de contacto y del turno: nada clínico)
--   ag_turnos              los turnos (horas locales del negocio)
--   ag_espera              lista de espera
--   ag_cola                mensajes salientes escalonados (recordatorios, lista de espera, "volvé")
--   ag_integraciones       tokens de Mercado Pago (seña) y Google Calendar, cifrados
-- Solo crea tablas nuevas: no toca nada de lo existente. Idempotente.
-- Para volver atrás:
--   DROP TABLE ag_cola, ag_espera, ag_turnos, ag_servicio_profesional, ag_servicios, ag_bloqueos,
--              ag_horarios, ag_integraciones, ag_profesionales, ag_clientes, ag_ajustes;
--   DELETE FROM schema_migrations WHERE version = '016_agenda';
-- ============================================

CREATE TABLE IF NOT EXISTS ag_ajustes (
  clave VARCHAR(40) NOT NULL PRIMARY KEY,
  valor JSON NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_profesionales (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre VARCHAR(100) NOT NULL,
  user_id INT NULL,
  color VARCHAR(9) NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  orden INT NOT NULL DEFAULT 0,
  gcal_calendario VARCHAR(200) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ag_prof_activo (activo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_horarios (
  id INT AUTO_INCREMENT PRIMARY KEY,
  profesional_id INT NOT NULL,
  dia TINYINT NOT NULL,
  desde TIME NOT NULL,
  hasta TIME NOT NULL,
  INDEX idx_ag_hor_prof (profesional_id, dia),
  CONSTRAINT fk_ag_hor_prof FOREIGN KEY (profesional_id) REFERENCES ag_profesionales(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_bloqueos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  profesional_id INT NULL,
  tipo ENUM('vacaciones','bloqueo','cierre') NOT NULL DEFAULT 'bloqueo',
  desde DATETIME NOT NULL,
  hasta DATETIME NOT NULL,
  motivo VARCHAR(150) NULL,
  origen VARCHAR(20) NOT NULL DEFAULT 'manual',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ag_bloq_rango (desde, hasta),
  INDEX idx_ag_bloq_prof (profesional_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_servicios (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre VARCHAR(120) NOT NULL,
  descripcion VARCHAR(300) NULL,
  duracion_min INT NOT NULL DEFAULT 30,
  precio DECIMAL(14,2) NULL,
  buffer_min INT NOT NULL DEFAULT 0,
  indicaciones VARCHAR(500) NULL,
  sena_monto DECIMAL(14,2) NULL,
  volver_dias INT NULL,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  orden INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_servicio_profesional (
  servicio_id INT NOT NULL,
  profesional_id INT NOT NULL,
  PRIMARY KEY (servicio_id, profesional_id),
  CONSTRAINT fk_ag_sp_serv FOREIGN KEY (servicio_id) REFERENCES ag_servicios(id) ON DELETE CASCADE,
  CONSTRAINT fk_ag_sp_prof FOREIGN KEY (profesional_id) REFERENCES ag_profesionales(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_clientes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre VARCHAR(120) NULL,
  telefono VARCHAR(30) NULL,
  email VARCHAR(160) NULL,
  notas VARCHAR(500) NULL,
  no_volver TINYINT(1) NOT NULL DEFAULT 0,
  no_volver_at DATETIME NULL,
  es_prueba TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ag_cli_tel (telefono),
  INDEX idx_ag_cli_nombre (nombre)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_turnos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cliente_id INT NULL,
  servicio_id INT NULL,
  profesional_id INT NOT NULL,
  inicio DATETIME NOT NULL,
  fin DATETIME NOT NULL,
  buffer_min INT NOT NULL DEFAULT 0,
  estado ENUM('pendiente_sena','confirmado','asistio','no_vino','cancelado') NOT NULL DEFAULT 'confirmado',
  origen ENUM('bot','manual','espera') NOT NULL DEFAULT 'manual',
  sobreturno TINYINT(1) NOT NULL DEFAULT 0,
  fuera_horario TINYINT(1) NOT NULL DEFAULT 0,
  precio DECIMAL(14,2) NULL,
  sena_monto DECIMAL(14,2) NULL,
  sena_vence DATETIME NULL,
  sena_link VARCHAR(500) NULL,
  sena_pago_id VARCHAR(40) NULL,
  sena_pagada_at DATETIME NULL,
  recordatorio_24_at DATETIME NULL,
  recordatorio_2_at DATETIME NULL,
  respuesta_recordatorio ENUM('confirmo','reprogramo','cancelo') NULL,
  confirmado_cliente_at DATETIME NULL,
  cancelado_at DATETIME NULL,
  cancelado_por VARCHAR(20) NULL,
  motivo_cancelacion VARCHAR(150) NULL,
  reprogramado_de INT NULL,
  volver_enviado_at DATETIME NULL,
  notas VARCHAR(500) NULL,
  gcal_event_id VARCHAR(200) NULL,
  creado_por INT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ag_tur_prof_inicio (profesional_id, inicio),
  INDEX idx_ag_tur_inicio (inicio),
  INDEX idx_ag_tur_cliente (cliente_id),
  INDEX idx_ag_tur_estado (estado)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_espera (
  id INT AUTO_INCREMENT PRIMARY KEY,
  cliente_id INT NOT NULL,
  servicio_id INT NOT NULL,
  profesional_id INT NULL,
  desde DATE NULL,
  hasta DATE NULL,
  estado ENUM('activa','avisada','reservo','vencida','cancelada') NOT NULL DEFAULT 'activa',
  oferta_inicio DATETIME NULL,
  oferta_profesional_id INT NULL,
  oferta_vence DATETIME NULL,
  avisos INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ag_esp_estado (estado, servicio_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_cola (
  id INT AUTO_INCREMENT PRIMARY KEY,
  telefono VARCHAR(30) NOT NULL,
  texto TEXT NOT NULL,
  tipo VARCHAR(20) NOT NULL,
  turno_id INT NULL,
  enviar_desde DATETIME NOT NULL,
  enviado_at DATETIME NULL,
  intentos INT NOT NULL DEFAULT 0,
  error VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ag_cola_pend (enviado_at, enviar_desde)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ag_integraciones (
  id INT AUTO_INCREMENT PRIMARY KEY,
  tipo ENUM('mercadopago','google') NOT NULL,
  profesional_id INT NOT NULL DEFAULT 0,
  cuenta VARCHAR(160) NULL,
  datos_cifrados TEXT NOT NULL,
  estado VARCHAR(20) NOT NULL DEFAULT 'conectado',
  error VARCHAR(255) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_ag_int (tipo, profesional_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
