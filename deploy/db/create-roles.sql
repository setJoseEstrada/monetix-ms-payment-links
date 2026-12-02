-- =====================================================================
-- Producción (RDS PostgreSQL). BORRADOR: lo ejecuta infraestructura una sola vez,
-- con el usuario maestro de RDS, NUNCA la aplicación. Las contraseñas las genera
-- Secrets Manager (rotación automática) y aquí se ponen solo al crear el rol.
-- =====================================================================
CREATE ROLE monetix_migrator     LOGIN PASSWORD '<desde Secrets Manager: monetix/ms-payment-links/production/migrator>';
CREATE ROLE ms_payment_links_app LOGIN PASSWORD '<desde Secrets Manager: monetix/ms-payment-links/production>' CONNECTION LIMIT 200;
CREATE ROLE monetix_readonly     LOGIN PASSWORD '<desde Secrets Manager: monetix/readonly>';

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE monetix FROM PUBLIC;
GRANT CONNECT ON DATABASE monetix TO monetix_migrator, ms_payment_links_app, monetix_readonly;
-- Settlement tiene su propia base y sus roles: ver monetix-worker-settlement/deploy/db.
GRANT USAGE, CREATE ON SCHEMA public TO monetix_migrator;

-- Opcional en RDS: obligar TLS por usuario
-- ALTER ROLE ms_payment_links_app SET ssl = on;  (en RDS se usa el parámetro rds.force_ssl = 1)

-- Los permisos sobre tablas NO se dan aquí: los otorga la migración
-- migrations/1733000000001-LeastPrivilegeGrants.ts para que queden versionados con el esquema.
