-- =====================================================================
-- SOLO DESARROLLO LOCAL. Crea los usuarios (roles) de la base con contraseñas
-- de ejemplo. En AWS los crea infraestructura (Terraform/DBA) y las contraseñas
-- viven en Secrets Manager. Ver db/payment-links/create-roles.sql en monetix-platform-deploy.
-- =====================================================================

-- Dueño del esquema: el ÚNICO que puede crear/alterar tablas. Lo usa `migrate`.
CREATE ROLE monetix_migrator LOGIN PASSWORD 'migrator_local_only';
-- API de pagos: SELECT/INSERT/UPDATE en sus tablas (los GRANT están en la migración 1733000000001).
CREATE ROLE ms_payment_links_app LOGIN PASSWORD 'app_local_only' CONNECTION LIMIT 100;
-- Settlement ya no usa esta base: tiene la suya (monetix-worker-settlement).
-- Reportes y soporte: solo lectura, sin PII.
CREATE ROLE monetix_readonly LOGIN PASSWORD 'readonly_local_only';

-- Base de pruebas e2e, separada de la de desarrollo.
CREATE DATABASE monetix_test OWNER monetix;

-- Nadie crea objetos en public salvo el migrador.
\connect monetix
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO monetix_migrator;

\connect monetix_test
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO monetix_migrator;
