import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Esquema de monetix-ms-payment-links.
 *
 * Convenciones (ver docs/MANUAL_TECNICO.md):
 *  - Tablas en singular y snake_case (merchant, payment_link). Columnas snake_case.
 *    En TypeScript se mapean a camelCase (Data Mapper en infrastructure/persistence).
 *  - Catálogos con llave natural `code` (ACTIVE, CARD, MXN...): legibles en consultas y logs,
 *    estables entre ambientes y sin JOIN para saber qué significa un valor.
 *  - Dinero en `*_minor` (centavos, bigint). Nunca float/numeric con decimales en JS.
 *  - Nunca se guarda PAN, CVV ni cardToken.
 *  - SQL explícito: las garantías (UNIQUE, índices parciales, CHECK, triggers) se revisan aquí.
 */
export class InitialSchema1733000000000 implements MigrationInterface {
  name = 'InitialSchema1733000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      -- =====================================================================
      -- CATÁLOGOS
      -- =====================================================================
      -- ISO 3166-1 alfa-2: país del comercio (regulación, impuestos, enrutamiento).
      CREATE TABLE country (
        country_code   char(2) PRIMARY KEY CHECK (country_code ~ '^[A-Z]{2}$'),
        name           text NOT NULL
      );

      -- ISO 4217: código alfabético de 3 letras y número de decimales de la moneda.
      CREATE TABLE currency (
        currency_code  char(3) PRIMARY KEY CHECK (currency_code ~ '^[A-Z]{3}$'),
        name           text NOT NULL,
        minor_units    smallint NOT NULL CHECK (minor_units BETWEEN 0 AND 4)
      );

      CREATE TABLE payment_link_status (
        code         varchar(20) PRIMARY KEY,
        description  text NOT NULL,
        is_final     boolean NOT NULL
      );

      CREATE TABLE payment_method_type (
        code         varchar(20) PRIMARY KEY,
        description  text NOT NULL
      );

      CREATE TABLE payment_confirmation_status (
        code         varchar(20) PRIMARY KEY,
        description  text NOT NULL
      );

      CREATE TABLE channel_type (
        code         varchar(20) PRIMARY KEY,
        description  text NOT NULL
      );

      -- =====================================================================
      -- PROVEEDORES Y COMERCIOS
      -- =====================================================================
      CREATE TABLE payment_provider (
        provider_id  smallint PRIMARY KEY,
        code         varchar(40) NOT NULL UNIQUE,
        name         text NOT NULL,
        type         varchar(20) NOT NULL CHECK (type IN ('ACQUIRER','GATEWAY','SPEI','CASH_NETWORK'))
      );

      -- Configuración NO sensible por ambiente. Los secretos viven en AWS Secrets Manager;
      -- aquí solo se guarda el NOMBRE del secreto (secret_ref), nunca su valor.
      CREATE TABLE provider_config (
        provider_config_id  serial PRIMARY KEY,
        provider_id         smallint NOT NULL REFERENCES payment_provider(provider_id),
        environment         varchar(20) NOT NULL CHECK (environment IN ('local','test','staging','production')),
        base_url            text NOT NULL,
        timeout_ms          integer NOT NULL CHECK (timeout_ms BETWEEN 100 AND 30000),
        secret_ref          text NOT NULL,
        UNIQUE (provider_id, environment)
      );

      CREATE TABLE merchant (
        merchant_id  varchar(40) PRIMARY KEY,
        legal_name   text NOT NULL,
        trade_name   text NOT NULL,
        mcc          char(4) NOT NULL CHECK (mcc ~ '^[0-9]{4}$'), -- ISO 18245: Merchant Category Code (giro)
        country_code char(2) NOT NULL REFERENCES country(country_code), -- ISO 3166-1 alfa-2
        fee_bps      integer NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000), -- 350 = 3.50 %
        status       varchar(20) NOT NULL CHECK (status IN ('ACTIVE','SUSPENDED')),
        created_at   timestamptz NOT NULL DEFAULT now()
      );

      -- Afiliación del comercio con cada proveedor (el id que el proveedor le asignó).
      CREATE TABLE merchant_provider (
        merchant_provider_id  serial PRIMARY KEY,
        merchant_id           varchar(40) NOT NULL REFERENCES merchant(merchant_id),
        provider_id           smallint NOT NULL REFERENCES payment_provider(provider_id),
        external_merchant_id  text NOT NULL,
        is_default            boolean NOT NULL DEFAULT false,
        UNIQUE (merchant_id, provider_id)
      );
      CREATE UNIQUE INDEX one_default_provider_per_merchant ON merchant_provider (merchant_id) WHERE is_default;

      -- Usuarios del portal (personas). El rol viaja en el JWT; aquí queda el directorio para auditoría.
      CREATE TABLE app_user (
        user_id      varchar(80) PRIMARY KEY,         -- = claim "sub" del JWT
        merchant_id  varchar(40) NOT NULL REFERENCES merchant(merchant_id),
        username     text NOT NULL,
        role         varchar(20) NOT NULL CHECK (role IN ('colaborador','auditor','gerente','api_client')),
        is_active    boolean NOT NULL DEFAULT true,
        created_at   timestamptz NOT NULL DEFAULT now()
      );

      -- Datos personales (PII) del pagador: mínimos y por comercio.
      CREATE TABLE customer (
        customer_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id  varchar(40) NOT NULL REFERENCES merchant(merchant_id),
        email        text,
        telephone    varchar(20),
        created_at   timestamptz NOT NULL DEFAULT now(),
        CHECK (email IS NOT NULL OR telephone IS NOT NULL)
      );
      CREATE INDEX customer_by_merchant ON customer (merchant_id);

      -- =====================================================================
      -- PAYMENT LINK
      -- =====================================================================
      CREATE TABLE payment_link (
        payment_link_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id         varchar(40) NOT NULL REFERENCES merchant(merchant_id),
        provider_id         smallint NOT NULL REFERENCES payment_provider(provider_id),
        status_code         varchar(20) NOT NULL REFERENCES payment_link_status(code),
        token               varchar(64) NOT NULL UNIQUE,   -- aleatorio, no adivinable; va en la URL pública
        url                 text NOT NULL,
        amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
        currency_code       char(3) NOT NULL REFERENCES currency(currency_code),
        description         varchar(140) NOT NULL,
        expire_date         timestamptz NOT NULL,
        additional_info     jsonb NOT NULL DEFAULT '{}'::jsonb,
        customer_id         uuid REFERENCES customer(customer_id),
        created_by_user_id  varchar(80) NOT NULL REFERENCES app_user(user_id),
        paid_payment_id     uuid,
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX payment_link_by_merchant ON payment_link (merchant_id, created_at DESC);
      CREATE INDEX payment_link_to_expire ON payment_link (expire_date) WHERE status_code = 'ACTIVE';

      -- Bitácora de cambios de estado del link (de -> a, quién, por qué). Solo inserción.
      CREATE TABLE payment_link_status_history (
        history_id          bigserial PRIMARY KEY,
        payment_link_id     uuid NOT NULL REFERENCES payment_link(payment_link_id),
        from_status_code    varchar(20) REFERENCES payment_link_status(code),   -- NULL al crearse
        to_status_code      varchar(20) NOT NULL REFERENCES payment_link_status(code),
        changed_by          varchar(80) NOT NULL,   -- user_id o 'system:<job>'
        reason              text,
        request_id          text,
        changed_at          timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX status_history_by_link ON payment_link_status_history (payment_link_id, history_id);

      -- Envíos del link al cliente por canal (SMS, EMAIL, WHATSAPP).
      CREATE TABLE payment_link_dispatch (
        dispatch_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        payment_link_id     uuid NOT NULL REFERENCES payment_link(payment_link_id),
        channel_type_code   varchar(20) NOT NULL REFERENCES channel_type(code),
        status              varchar(20) NOT NULL CHECK (status IN ('PENDING','SENT','FAILED')),
        recipient_address   text NOT NULL,
        created_at          timestamptz NOT NULL DEFAULT now(),
        sent_at             timestamptz
      );
      CREATE INDEX dispatch_pending ON payment_link_dispatch (created_at) WHERE status = 'PENDING';

      -- =====================================================================
      -- COBRO (transacción con el adquirente; lo que pide la Parte A)
      -- =====================================================================
      CREATE TABLE payment (
        payment_id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id              varchar(40) NOT NULL REFERENCES merchant(merchant_id),
        payment_link_id          uuid REFERENCES payment_link(payment_link_id),
        provider_id              smallint NOT NULL REFERENCES payment_provider(provider_id),
        payment_method_type_code varchar(20) NOT NULL REFERENCES payment_method_type(code),
        amount_minor             bigint NOT NULL CHECK (amount_minor > 0),
        currency_code            char(3) NOT NULL REFERENCES currency(currency_code),
        reference                varchar(64) NOT NULL,
        status                   varchar(20) NOT NULL CHECK (status IN
                                   ('PENDING','APPROVED','DECLINED','PENDING_REVERSAL','REVERSED','REVERSAL_FAILED','CANCELLED')),
        decline_reason           text,
        response_code            varchar(2),      -- ISO 8583 campo 39 (00 = aprobado, 51 = fondos insuficientes...)
        authorization_code       varchar(6),      -- ISO 8583 campo 38: código de autorización del emisor
        provider_payment_reference text,
        reversal_attempts        integer NOT NULL DEFAULT 0,
        next_reversal_at         timestamptz,
        last_error               text,
        created_at               timestamptz NOT NULL DEFAULT now(),
        updated_at               timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX payment_by_merchant ON payment (merchant_id, created_at DESC);
      CREATE INDEX payment_reversal_queue ON payment (next_reversal_at) WHERE status = 'PENDING_REVERSAL';
      CREATE INDEX payment_stale_pending ON payment (created_at) WHERE status = 'PENDING';
      -- Un link solo puede tener UN cobro vivo. Si dos clientes pagan a la vez, la BD rechaza al segundo.
      CREATE UNIQUE INDEX one_live_payment_per_link ON payment (payment_link_id)
        WHERE payment_link_id IS NOT NULL AND status IN ('PENDING','APPROVED','PENDING_REVERSAL');

      -- Confirmación del pago de un link (comprobante): se crea cuando el cobro del link se aprueba.
      CREATE TABLE payment_confirmation (
        payment_confirmation_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        payment_link_id             uuid NOT NULL REFERENCES payment_link(payment_link_id),
        payment_id                  uuid NOT NULL UNIQUE REFERENCES payment(payment_id),
        provider_id                 smallint NOT NULL REFERENCES payment_provider(provider_id),
        status_code                 varchar(20) NOT NULL REFERENCES payment_confirmation_status(code),
        payment_method_type_code    varchar(20) NOT NULL REFERENCES payment_method_type(code),
        provider_payment_reference  text NOT NULL,
        authorization_code          varchar(6) NOT NULL,   -- ISO 8583 campo 38, para conciliación y aclaraciones
        amount_minor                bigint NOT NULL CHECK (amount_minor > 0),
        currency_code               char(3) NOT NULL REFERENCES currency(currency_code),
        paid_at                     timestamptz NOT NULL,
        updated_at                  timestamptz NOT NULL DEFAULT now()
      );
      -- Un link pagado tiene a lo más UNA confirmación vigente.
      CREATE UNIQUE INDEX one_confirmed_per_link ON payment_confirmation (payment_link_id) WHERE status_code <> 'REVERSED';

      -- Notificaciones entrantes de proveedores (webhooks). El payload se guarda ya sin datos de tarjeta.
      CREATE TABLE webhook_event (
        webhook_event_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        provider_id              smallint NOT NULL REFERENCES payment_provider(provider_id),
        external_event_id        text NOT NULL,
        event_type               varchar(60) NOT NULL,
        payment_link_id          uuid REFERENCES payment_link(payment_link_id),
        payment_confirmation_id  uuid REFERENCES payment_confirmation(payment_confirmation_id),
        payload                  jsonb NOT NULL,
        signature_valid          boolean NOT NULL,
        received_at              timestamptz NOT NULL DEFAULT now(),
        processed_at             timestamptz,
        UNIQUE (provider_id, external_event_id)   -- el proveedor reintenta: no procesar dos veces
      );

      -- =====================================================================
      -- CONFIABILIDAD
      -- =====================================================================
      -- La garantía de idempotencia: PK (comercio, llave). Redis es solo un atajo.
      CREATE TABLE idempotency_key (
        merchant_id      varchar(40) NOT NULL,
        idem_key         varchar(64) NOT NULL,
        request_hash     char(64) NOT NULL,
        state            varchar(20) NOT NULL CHECK (state IN ('IN_PROGRESS','COMPLETED')),
        response_status  integer,
        response_body    jsonb,
        payment_id       uuid,
        created_at       timestamptz NOT NULL DEFAULT now(),
        expires_at       timestamptz NOT NULL DEFAULT now() + interval '48 hours',
        PRIMARY KEY (merchant_id, idem_key)
      );

      -- Outbox: el evento se guarda en la MISMA transacción que el cambio de estado.
      CREATE TABLE outbox_event (
        outbox_event_id  uuid PRIMARY KEY,
        aggregate_id     uuid NOT NULL,
        topic            text NOT NULL,
        msg_key          text NOT NULL,
        payload          jsonb NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        published_at     timestamptz,
        attempts         integer NOT NULL DEFAULT 0
      );
      CREATE INDEX outbox_pending ON outbox_event (created_at) WHERE published_at IS NULL;

      -- Bitácora general de quién hizo qué.
      CREATE TABLE audit_log (
        audit_log_id   bigserial PRIMARY KEY,
        merchant_id    varchar(40) NOT NULL,
        actor_id       varchar(80) NOT NULL,
        actor_roles    text[] NOT NULL,
        action         varchar(60) NOT NULL,
        resource_type  varchar(40) NOT NULL,
        resource_id    text NOT NULL,
        request_id     text,
        details        jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at     timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX audit_by_merchant ON audit_log (merchant_id, audit_log_id DESC);

      -- Tablas de bitácora: un trigger impide UPDATE y DELETE (TRUNCATE de pruebas sí funciona).
      CREATE FUNCTION forbid_update_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION '% es solo de inserción', TG_TABLE_NAME; END $$;
      CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
        FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
      CREATE TRIGGER status_history_append_only BEFORE UPDATE OR DELETE ON payment_link_status_history
        FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();

      -- =====================================================================
      -- SETTLEMENT (dueño: servicio settlement)
      -- =====================================================================
      CREATE TABLE processed_event (
        consumer      varchar(40) NOT NULL,
        event_id      uuid NOT NULL,
        processed_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (consumer, event_id)
      );

      CREATE TABLE ledger_entry (
        ledger_entry_id  bigserial PRIMARY KEY,
        merchant_id      varchar(40) NOT NULL,
        payment_id       uuid NOT NULL,
        event_id         uuid NOT NULL,
        entry_type       varchar(10) NOT NULL CHECK (entry_type IN ('CREDIT','DEBIT')),
        gross_minor      bigint NOT NULL,
        fee_minor        bigint NOT NULL,
        net_minor        bigint NOT NULL,
        currency_code    char(3) NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        UNIQUE (payment_id, entry_type) -- un cobro se abona una vez y se debita una vez
      );

      CREATE TABLE merchant_balance (
        merchant_id    varchar(40) NOT NULL,
        currency_code  char(3) NOT NULL,
        balance_minor  bigint NOT NULL DEFAULT 0,
        updated_at     timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (merchant_id, currency_code)
      );

      -- =====================================================================
      -- DATOS INICIALES
      -- =====================================================================
      INSERT INTO country VALUES ('MX','México'), ('US','Estados Unidos');
      INSERT INTO currency VALUES ('MXN','Peso mexicano',2), ('USD','Dólar estadounidense',2);
      INSERT INTO payment_link_status VALUES
        ('DRAFT','Creado sin publicar (reservado)', false),
        ('ACTIVE','Publicado, se puede pagar', false),
        ('PAID','Pagado', true),
        ('EXPIRED','Venció sin pago', true),
        ('CANCELLED','Cancelado por el comercio', true);
      INSERT INTO payment_method_type VALUES ('CARD','Tarjeta (token)'), ('SPEI','Transferencia SPEI'), ('CASH','Efectivo en tienda');
      INSERT INTO payment_confirmation_status VALUES
        ('CONFIRMED','Pago confirmado por el proveedor'),
        ('PARTIAL','Pago o devolución parcial (reservado: el caso exige monto exacto)'),
        ('REVERSED','Pago revertido o cancelado');
      INSERT INTO channel_type VALUES ('SMS','Mensaje de texto'), ('EMAIL','Correo electrónico'), ('WHATSAPP','WhatsApp');

      INSERT INTO payment_provider VALUES (1,'SIM_ACQUIRER','Adquirente simulado','ACQUIRER');
      INSERT INTO provider_config (provider_id, environment, base_url, timeout_ms, secret_ref) VALUES
        (1,'local','http://acquirer.local',5000,'local/.env:ACQUIRER_API_KEY'),
        (1,'production','https://api.acquirer.example',5000,'arn:aws:secretsmanager:us-east-1:000000000000:secret:monetix/ms-payment-links');

      INSERT INTO merchant VALUES
        ('m-42','Tienda Norte SA de CV','Tienda Norte','5411','MX',350,'ACTIVE', now()),
        ('m-77','Café Sur SA de CV','Café Sur','5814','MX',290,'ACTIVE', now()),
        ('m-99','Comercio Suspendido SA','Suspendido','5999','MX',350,'SUSPENDED', now());
      INSERT INTO merchant_provider (merchant_id, provider_id, external_merchant_id, is_default) VALUES
        ('m-42',1,'SIM-000042',true), ('m-77',1,'SIM-000077',true), ('m-99',1,'SIM-000099',true);

      -- user_id = "<rol>@<comercio>"; es el "sub" que emite scripts/mint-token.ts
      INSERT INTO app_user (user_id, merchant_id, username, role)
      SELECT r || '@' || m, m, r || ' de ' || m, r
        FROM unnest(ARRAY['colaborador','auditor','gerente','api_client']) r, unnest(ARRAY['m-42','m-77','m-99']) m;
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`
      DROP TABLE IF EXISTS merchant_balance, ledger_entry, processed_event, audit_log, outbox_event, idempotency_key,
        webhook_event, payment_confirmation, payment, payment_link_dispatch, payment_link_status_history, payment_link,
        customer, app_user, merchant_provider, merchant, provider_config, payment_provider,
        channel_type, payment_confirmation_status, payment_method_type, payment_link_status, currency, country CASCADE;
      DROP FUNCTION IF EXISTS forbid_update_delete();
    `);
  }
}
