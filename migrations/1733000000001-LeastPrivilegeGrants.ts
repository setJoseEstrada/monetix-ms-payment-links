import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Permisos mínimos por rol de base de datos. Los ROLES (usuarios) los crea infraestructura
 * (Terraform/DBA en AWS, docker/postgres-init.sql en local) porque crear usuarios requiere
 * privilegios que la app nunca debe tener. Esta migración solo otorga permisos sobre las tablas,
 * así los permisos quedan versionados junto con el esquema.
 *
 *  ms_payment_links_app  API de pagos: lee catálogos, escribe sus tablas, bitácoras SOLO INSERT, sin DELETE ni DDL.
 *  ms_settlement_app     settlement: solo sus tablas + leer la comisión del comercio. No ve cobros ni PII.
 *  monetix_readonly      reportes/soporte: SELECT de todo excepto PII (customer) e idempotencia.
 *
 * Si un rol no existe (p. ej. en una base de prueba sin roles), se omite.
 */
export class LeastPrivilegeGrants1733000000001 implements MigrationInterface {
  name = 'LeastPrivilegeGrants1733000000001';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ms_payment_links_app') THEN
          GRANT USAGE ON SCHEMA public TO ms_payment_links_app;
          -- catálogos y configuración: solo lectura
          GRANT SELECT ON currency, country, payment_link_status, payment_method_type, payment_confirmation_status,
                          channel_type, payment_provider, provider_config, merchant, merchant_provider, app_user
                 TO ms_payment_links_app;
          -- tablas operativas: leer, insertar, actualizar. Nunca DELETE.
          GRANT SELECT, INSERT, UPDATE ON payment_link, payment, payment_confirmation, payment_link_dispatch,
                          customer, webhook_event, idempotency_key, outbox_event
                 TO ms_payment_links_app;
          -- bitácoras: solo leer e insertar (además el trigger impide UPDATE/DELETE)
          GRANT SELECT, INSERT ON audit_log, payment_link_status_history TO ms_payment_links_app;
          GRANT USAGE ON SEQUENCE audit_log_audit_log_id_seq, payment_link_status_history_history_id_seq TO ms_payment_links_app;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ms_settlement_app') THEN
          GRANT USAGE ON SCHEMA public TO ms_settlement_app;
          GRANT SELECT ON merchant TO ms_settlement_app;                   -- solo para leer fee_bps
          GRANT SELECT, INSERT ON processed_event, ledger_entry TO ms_settlement_app;
          GRANT SELECT, INSERT, UPDATE ON merchant_balance TO ms_settlement_app;
          GRANT USAGE ON SEQUENCE ledger_entry_ledger_entry_id_seq TO ms_settlement_app;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monetix_readonly') THEN
          GRANT USAGE ON SCHEMA public TO monetix_readonly;
          GRANT SELECT ON ALL TABLES IN SCHEMA public TO monetix_readonly;
          REVOKE SELECT ON customer, idempotency_key FROM monetix_readonly;  -- PII y respuestas guardadas
        END IF;
      END $$;
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$
      DECLARE r text;
      BEGIN
        FOREACH r IN ARRAY ARRAY['ms_payment_links_app','ms_settlement_app','monetix_readonly'] LOOP
          IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
            EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
          END IF;
        END LOOP;
      END $$;
    `);
  }
}
