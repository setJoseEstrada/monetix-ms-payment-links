import { EntityManager } from 'typeorm';
import { LIVE_STATUSES, Payment, PaymentStatus } from '../../domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../../domain/payment-link';
import {
  AuditEntry,
  AuditRepository,
  ConfirmationRepository,
  IdempotencyRecord,
  IdempotencyRepository,
  LinkStatusChange,
  OutboxRepository,
  PaymentLinkRepository,
  PaymentRepository,
  StoredResponse,
} from '../../application/ports';
import { rowToLink, rowToPayment } from './mappers';

/*
 * Adaptadores de salida sobre TypeORM. Se usa EntityManager.query con SQL parametrizado
 * ($1, $2...) en lugar de QueryBuilder: las garantías (ON CONFLICT, WHERE status = ...,
 * FOR UPDATE SKIP LOCKED) quedan explícitas y revisables. Parámetros siempre ligados:
 * nunca se concatena input del usuario (inyección SQL).
 *
 * Cada repositorio recibe el EntityManager de la transacción en curso (Unit of Work).
 * Toda consulta de lectura filtra por merchant_id: aislamiento por comercio en la propia SQL.
 */

export class PgPaymentRepository implements PaymentRepository {
  constructor(private readonly m: EntityManager) {}

  async insert(p: Payment): Promise<void> {
    await this.m.query(
      `INSERT INTO payment (payment_id, merchant_id, payment_link_id, provider_id, payment_method_type_code,
                            amount_minor, currency_code, reference, status, fee_bps, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'CARD',$5,$6,$7,$8,$9,$10,$10)`,
      [p.id, p.merchantId, p.paymentLinkId, p.providerId, p.amount.amountMinor, p.amount.currency, p.reference, p.status, p.feeBps, p.createdAt],
    );
  }

  async findById(merchantId: string, id: string): Promise<Payment | null> {
    const rows = await this.m.query(`SELECT * FROM payment WHERE payment_id = $1 AND merchant_id = $2`, [id, merchantId]);
    return rows[0] ? rowToPayment(rows[0]) : null;
  }

  async listByMerchant(merchantId: string, limit: number): Promise<Payment[]> {
    const rows = await this.m.query(
      `SELECT * FROM payment WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [merchantId, limit],
    );
    return rows.map(rowToPayment);
  }

  /**
   * Bloqueo optimista por estado: solo actualiza si el estado sigue siendo `expected`.
   * Si otro proceso ya lo cambió, afecta 0 filas y el llamador decide.
   */
  async saveTransition(p: Payment, expected: PaymentStatus, nextReversalInMs: number | null = null): Promise<boolean> {
    const [, affected] = await this.m.query(
      `UPDATE payment
          SET status = $3, decline_reason = $4, provider_payment_reference = $5, reversal_attempts = $6, last_error = $7,
              next_reversal_at = CASE WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(secs => $8::int / 1000.0) END,
              response_code = $10, authorization_code = $11, updated_at = now()
        WHERE payment_id = $1 AND merchant_id = $2 AND status = $9`,
      [p.id, p.merchantId, p.status, p.declineReason, p.acquirerRef, p.reversalAttempts, p.lastError, nextReversalInMs, expected,
       p.responseCode, p.authorizationCode],
    );
    return affected === 1;
  }
}

export class PgPaymentLinkRepository implements PaymentLinkRepository {
  constructor(private readonly m: EntityManager) {}

  async insert(l: PaymentLink): Promise<void> {
    await this.m.query(
      `INSERT INTO payment_link (payment_link_id, merchant_id, provider_id, status_code, token, url, amount_minor, currency_code,
                                 description, expire_date, additional_info, customer_id, created_by_user_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
      [l.id, l.merchantId, l.providerId, l.storedStatus, l.token, l.url, l.amount.amountMinor, l.amount.currency,
       l.description, l.expiresAt, JSON.stringify(l.additionalInfo), l.customerId, l.createdBy, l.createdAt],
    );
  }

  async findById(merchantId: string, id: string): Promise<PaymentLink | null> {
    const rows = await this.m.query(`SELECT * FROM payment_link WHERE payment_link_id = $1 AND merchant_id = $2`, [id, merchantId]);
    return rows[0] ? rowToLink(rows[0]) : null;
  }

  async findByIdForUpdate(merchantId: string, id: string): Promise<PaymentLink | null> {
    const rows = await this.m.query(
      `SELECT * FROM payment_link WHERE payment_link_id = $1 AND merchant_id = $2 FOR UPDATE`,
      [id, merchantId],
    );
    return rows[0] ? rowToLink(rows[0]) : null;
  }

  async list(merchantId: string, opts: { status?: PaymentLinkStatus; limit: number }): Promise<PaymentLink[]> {
    const rows = await this.m.query(
      `SELECT * FROM payment_link
        WHERE merchant_id = $1 AND ($2::text IS NULL OR status_code = $2)
        ORDER BY created_at DESC LIMIT $3`,
      [merchantId, opts.status ?? null, opts.limit],
    );
    return rows.map(rowToLink);
  }

  async markPaid(merchantId: string, id: string, paymentId: string): Promise<boolean> {
    const [, affected] = await this.m.query(
      `UPDATE payment_link SET status_code = 'PAID', paid_payment_id = $3, updated_at = now()
        WHERE payment_link_id = $1 AND merchant_id = $2 AND status_code = 'ACTIVE'`,
      [id, merchantId, paymentId],
    );
    return affected === 1;
  }

  async saveCancelled(merchantId: string, id: string): Promise<boolean> {
    const [, affected] = await this.m.query(
      `UPDATE payment_link SET status_code = 'CANCELLED', updated_at = now()
        WHERE payment_link_id = $1 AND merchant_id = $2 AND status_code = 'ACTIVE'`,
      [id, merchantId],
    );
    return affected === 1;
  }

  async hasLivePayment(id: string): Promise<boolean> {
    const rows = await this.m.query(
      `SELECT 1 FROM payment WHERE payment_link_id = $1 AND status = ANY($2) LIMIT 1`,
      [id, LIVE_STATUSES],
    );
    return rows.length > 0;
  }

  async recordStatusChange(c: LinkStatusChange): Promise<void> {
    await this.m.query(
      `INSERT INTO payment_link_status_history (payment_link_id, from_status_code, to_status_code, changed_by, reason, request_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [c.linkId, c.from, c.to, c.changedBy, c.reason ?? null, c.requestId ?? null],
    );
  }

  async history(merchantId: string, id: string): Promise<LinkStatusChange[] | null> {
    const owner = await this.m.query(`SELECT 1 FROM payment_link WHERE payment_link_id = $1 AND merchant_id = $2`, [id, merchantId]);
    if (owner.length === 0) return null;
    const rows = await this.m.query(
      `SELECT * FROM payment_link_status_history WHERE payment_link_id = $1 ORDER BY history_id`,
      [id],
    );
    return rows.map((r: any) => ({
      linkId: r.payment_link_id,
      from: r.from_status_code,
      to: r.to_status_code,
      changedBy: r.changed_by,
      reason: r.reason,
      requestId: r.request_id,
      changedAt: new Date(r.changed_at).toISOString(),
    }));
  }

  async insertCustomer(c: { id: string; merchantId: string; email?: string; telephone?: string }): Promise<void> {
    await this.m.query(
      `INSERT INTO customer (customer_id, merchant_id, email, telephone) VALUES ($1,$2,$3,$4)`,
      [c.id, c.merchantId, c.email ?? null, c.telephone ?? null],
    );
  }

  async insertDispatch(d: { linkId: string; channel: string; recipient: string }): Promise<void> {
    await this.m.query(
      `INSERT INTO payment_link_dispatch (payment_link_id, channel_type_code, status, recipient_address) VALUES ($1,$2,'PENDING',$3)`,
      [d.linkId, d.channel, d.recipient],
    );
  }
}

export class PgConfirmationRepository implements ConfirmationRepository {
  constructor(private readonly m: EntityManager) {}

  async confirm(c: Parameters<ConfirmationRepository['confirm']>[0]): Promise<void> {
    await this.m.query(
      `INSERT INTO payment_confirmation (payment_link_id, payment_id, provider_id, status_code, payment_method_type_code,
                                         provider_payment_reference, authorization_code, amount_minor, currency_code, paid_at)
       VALUES ($1,$2,$3,'CONFIRMED','CARD',$4,$5,$6,$7,$8)`,
      [c.linkId, c.paymentId, c.providerId, c.providerReference, c.authorizationCode, c.amountMinor, c.currency, c.paidAt],
    );
  }

  async markReversed(paymentId: string): Promise<boolean> {
    const [, affected] = await this.m.query(
      `UPDATE payment_confirmation SET status_code = 'REVERSED', updated_at = now()
        WHERE payment_id = $1 AND status_code <> 'REVERSED'`,
      [paymentId],
    );
    return affected === 1;
  }
}

export class PgIdempotencyRepository implements IdempotencyRepository {
  constructor(private readonly m: EntityManager) {}

  async reserve(merchantId: string, key: string, requestHash: string, paymentId: string): Promise<boolean> {
    const rows = await this.m.query(
      `INSERT INTO idempotency_key (merchant_id, idem_key, request_hash, state, payment_id)
       VALUES ($1,$2,$3,'IN_PROGRESS',$4)
       ON CONFLICT (merchant_id, idem_key) DO NOTHING
       RETURNING idem_key`,
      [merchantId, key, requestHash, paymentId],
    );
    return rows.length === 1;
  }

  async find(merchantId: string, key: string): Promise<IdempotencyRecord | null> {
    const rows = await this.m.query(
      `SELECT request_hash, state, response_status, response_body FROM idempotency_key WHERE merchant_id = $1 AND idem_key = $2`,
      [merchantId, key],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      requestHash: r.request_hash,
      state: r.state,
      response: r.response_status ? { status: r.response_status, body: r.response_body } : null,
    };
  }

  async complete(merchantId: string, key: string, response: StoredResponse): Promise<void> {
    await this.m.query(
      `UPDATE idempotency_key SET state = 'COMPLETED', response_status = $3, response_body = $4
        WHERE merchant_id = $1 AND idem_key = $2`,
      [merchantId, key, response.status, JSON.stringify(response.body)],
    );
  }
}

export class PgOutboxRepository implements OutboxRepository {
  constructor(private readonly m: EntityManager) {}

  async add(e: { aggregateId: string; topic: string; key: string; payload: Record<string, unknown>; headers?: Record<string, string> }): Promise<void> {
    await this.m.query(
      `INSERT INTO outbox_event (outbox_event_id, aggregate_id, topic, msg_key, payload, headers) VALUES ($1,$2,$3,$4,$5,$6)`,
      [e.payload.eventId, e.aggregateId, e.topic, e.key, JSON.stringify(e.payload), JSON.stringify(e.headers ?? {})],
    );
  }
}

export class PgAuditRepository implements AuditRepository {
  constructor(private readonly m: EntityManager) {}

  async record(a: AuditEntry): Promise<void> {
    await this.m.query(
      `INSERT INTO audit_log (merchant_id, actor_id, actor_roles, action, resource_type, resource_id, request_id, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [a.merchantId, a.actorId, a.actorRoles, a.action, a.resourceType, a.resourceId, a.requestId, JSON.stringify(a.details ?? {})],
    );
  }
}
