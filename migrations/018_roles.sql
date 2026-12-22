-- ============================================
-- MIGRACIÓN 018 — Roles editables por CRM
--   roles            roles de la cuenta: nombre, color, orden, de quién depende, qué leads ve
--                    (propios / equipo / todos), si recibe leads en el reparto y permisos por
--                    módulo (JSON: { "leads": ["ver","crear",...], ... }). IDs fijos para los que
--                    vienen cargados (1 owner ... 7 administración); los nuevos arrancan en 100.
--   users.role_id    rol de cada usuario. Se completa desde users.role (owner, director -> admin,
--                    gerente, supervisor, vendedor). users.role queda y se sigue llenando con un
--                    valor equivalente, para poder volver al código anterior sin perder accesos.
-- Solo agrega una tabla y una columna; no borra ni cambia datos existentes. Idempotente.
-- Para volver atrás:
--   ALTER TABLE users DROP COLUMN role_id;
--   DROP TABLE roles;
--   DELETE FROM schema_migrations WHERE version = '018_roles';
-- ============================================

CREATE TABLE IF NOT EXISTS roles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  clave VARCHAR(40) NULL,
  nombre VARCHAR(60) NOT NULL,
  color VARCHAR(9) NOT NULL DEFAULT '#64748B',
  orden INT NOT NULL DEFAULT 100,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  sistema TINYINT(1) NOT NULL DEFAULT 0,
  depende_de INT NULL,
  alcance ENUM('propios','equipo','todos') NOT NULL DEFAULT 'propios',
  recibe_leads TINYINT(1) NOT NULL DEFAULT 0,
  permisos JSON NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_roles_clave (clave),
  INDEX idx_roles_activo (activo)
) ENGINE=InnoDB AUTO_INCREMENT=100 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO roles (id, clave, nombre, color, orden, activo, sistema, depende_de, alcance, recibe_leads, permisos) VALUES
  (1, 'owner', 'Dueño', '#7C3AED', 1, 1, 1, NULL, 'todos', 0, '{"leads":["ver","crear","editar","eliminar","exportar","reasignar"],"reparto":["ver","editar"],"seguimiento":["ver","crear","editar","eliminar","reasignar"],"whatsapp":["ver","crear","editar","eliminar"],"agente_ia":["ver","editar","aprobar"],"presupuestos":["ver","crear","editar","eliminar","aprobar"],"scoring":["ver","crear","editar","aprobar"],"metas":["ver","editar"],"reportes":["ver","exportar"],"usuarios":["ver","crear","editar","eliminar"],"roles":["ver","crear","editar","eliminar"],"configuracion":["ver","editar"],"auditoria":["ver"]}'),
  (2, 'admin', 'Admin', '#2563EB', 2, 1, 1, 1, 'todos', 0, '{"leads":["ver","crear","editar","eliminar","exportar","reasignar"],"reparto":["ver","editar"],"seguimiento":["ver","crear","editar","eliminar","reasignar"],"whatsapp":["ver","crear","editar","eliminar"],"agente_ia":["ver","editar","aprobar"],"presupuestos":["ver","crear","editar","eliminar","aprobar"],"scoring":["ver","crear","editar","aprobar"],"metas":["ver","editar"],"reportes":["ver","exportar"],"usuarios":["ver","crear","editar","eliminar"],"roles":["ver","crear","editar","eliminar"],"configuracion":["ver","editar"],"auditoria":["ver"]}'),
  (3, 'gerente', 'Gerente', '#0891B2', 3, 1, 1, 2, 'equipo', 0, '{"leads":["ver","crear","editar","exportar","reasignar"],"reparto":["ver","editar"],"seguimiento":["ver","crear","editar","eliminar","reasignar"],"whatsapp":["ver","crear","editar"],"agente_ia":["ver","aprobar"],"presupuestos":["ver","crear","editar","eliminar","aprobar"],"scoring":["ver"],"metas":["ver","editar"],"reportes":["ver","exportar"],"usuarios":["ver","crear","editar"]}'),
  (4, 'supervisor', 'Supervisor', '#059669', 4, 1, 1, 3, 'equipo', 0, '{"leads":["ver","crear","editar","exportar","reasignar"],"reparto":["ver","editar"],"seguimiento":["ver","crear","editar","eliminar","reasignar"],"whatsapp":["ver","crear"],"presupuestos":["ver","crear","editar"],"scoring":["ver"],"metas":["ver","editar"],"usuarios":["ver"]}'),
  (5, 'vendedor', 'Vendedor', '#D97706', 5, 1, 1, 4, 'propios', 1, '{"leads":["ver","crear","editar"],"seguimiento":["ver","crear","editar","eliminar"],"whatsapp":["ver","crear"],"presupuestos":["ver","crear","editar"],"metas":["ver"]}'),
  (6, 'scoring', 'Scoring', '#DB2777', 6, 1, 1, 2, 'todos', 0, '{"leads":["ver","editar"],"seguimiento":["ver","crear","editar"],"presupuestos":["ver"],"scoring":["ver","crear","editar","aprobar"]}'),
  (7, 'administracion', 'Administración', '#475569', 7, 1, 1, 2, 'todos', 0, '{"leads":["ver","exportar"],"seguimiento":["ver","crear","editar"],"presupuestos":["ver"],"metas":["ver"],"reportes":["ver","exportar"]}');

-- Los roles nuevos arrancan en 100 (los fijos quedan libres aunque se agreguen más adelante)
ALTER TABLE roles AUTO_INCREMENT = 100;

SET @existe := (SELECT COUNT(*) FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role_id');
SET @sql := IF(@existe = 0,
  'ALTER TABLE users ADD COLUMN role_id INT NULL AFTER role, ADD INDEX idx_users_role_id (role_id)',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

UPDATE users SET role_id = CASE role
    WHEN 'owner' THEN 1 WHEN 'director' THEN 2 WHEN 'gerente' THEN 3 WHEN 'supervisor' THEN 4 ELSE 5 END
  WHERE role_id IS NULL;
