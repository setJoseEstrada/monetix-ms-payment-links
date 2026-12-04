import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settlement se separó a su propio servicio (monetix-worker-settlement) con su propia base.
 *
 *  1. payment.fee_bps: la comisión se CONGELA al crear el cobro y viaja en el evento v2.
 *     Los cobros existentes toman la tarifa vigente del comercio (backfill).
 *  2. outbox_event.headers: metadatos de transporte del mensaje (W3C traceparent).
 *  3. Columnas financieras inmutables: la app ya no tiene UPDATE sobre toda la tabla payment,
 *     solo sobre las columnas de estado. Monto, moneda, comercio y comisión no se pueden cambiar
 *     ni con una inyección SQL.
 *  4. Las tablas de settlement salen de esta base (fase "contract"). En un ambiente con datos,
 *     este paso va en un deploy POSTERIOR, cuando el worker ya consumió con su base nueva
 *     y se verificó que su saldo cuadra (expand -> migrar -> contract).
 */
export class SettlementSplit1733000000002 implements MigrationInterface {
  name = 'SettlementSplit1733000000002';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE payment ADD COLUMN fee_bps integer;
      UPDATE payment p SET fee_bps = m.fee_bps FROM merchant m WHERE m.merchant_id = p.merchant_id;
      ALTER TABLE payment ALTER COLUMN fee_bps SET NOT NULL,
        ADD CONSTRAINT payment_fee_bps_range CHECK (fee_bps BETWEEN 0 AND 10000);
      COMMENT ON COLUMN payment.fee_bps IS 'Comisión en puntos base congelada al crear el cobro; viaja en el evento';

      ALTER TABLE outbox_event ADD COLUMN headers jsonb NOT NULL DEFAULT '{}'::jsonb;
      COMMENT ON COLUMN outbox_event.headers IS 'Headers del mensaje de Kafka (traceparent W3C)';

      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ms_payment_links_app') THEN
          REVOKE UPDATE ON payment FROM ms_payment_links_app;
          GRANT UPDATE (status, decline_reason, provider_payment_reference, response_code, authorization_code,
                        reversal_attempts, last_error, next_reversal_at, updated_at) ON payment TO ms_payment_links_app;
        END IF;
      END $$;

      DROP TABLE IF EXISTS merchant_balance, ledger_entry, processed_event;
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ms_payment_links_app') THEN
          GRANT UPDATE ON payment TO ms_payment_links_app;
        END IF;
      END $$;
      ALTER TABLE outbox_event DROP COLUMN headers;
      ALTER TABLE payment DROP CONSTRAINT payment_fee_bps_range, DROP COLUMN fee_bps;
      CREATE TABLE processed_event (consumer varchar(40) NOT NULL, event_id uuid NOT NULL,
        processed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (consumer, event_id));
      CREATE TABLE ledger_entry (ledger_entry_id bigserial PRIMARY KEY, merchant_id varchar(40) NOT NULL,
        payment_id uuid NOT NULL, event_id uuid NOT NULL,
        entry_type varchar(10) NOT NULL CHECK (entry_type IN ('CREDIT','DEBIT')),
        gross_minor bigint NOT NULL, fee_minor bigint NOT NULL, net_minor bigint NOT NULL,
        currency_code char(3) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (payment_id, entry_type));
      CREATE TABLE merchant_balance (merchant_id varchar(40) NOT NULL, currency_code char(3) NOT NULL,
        balance_minor bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (merchant_id, currency_code));
    `);
  }
}
