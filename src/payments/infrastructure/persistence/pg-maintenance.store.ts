import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DATA_SOURCE } from '../../../shared/infrastructure/tokens';
import { LIVE_STATUSES, Payment } from '../../domain/payment';
import { MaintenanceStore, OutgoingMessage } from '../../application/ports';
import { rowToPayment } from './mappers';

@Injectable()
export class PgMaintenanceStore implements MaintenanceStore {
  constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource) {}

  /**
   * Reclamo con lease: en una sola sentencia se bloquean filas libres (SKIP LOCKED salta las
   * que otra réplica ya tomó) y se empuja next_reversal_at al futuro. Así la llamada al
   * adquirente ocurre FUERA de la transacción y aun así nadie más toma ese cobro.
   */
  async claimReversals(limit: number, leaseMs: number): Promise<Payment[]> {
    const [rows] = await this.ds.query(
      `UPDATE payment SET next_reversal_at = now() + make_interval(secs => $2::int / 1000.0), updated_at = now()
        WHERE payment_id IN (
          SELECT payment_id FROM payment
           WHERE status = 'PENDING_REVERSAL' AND next_reversal_at <= now()
           ORDER BY next_reversal_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [limit, leaseMs],
    );
    return (rows ?? []).map(rowToPayment);
  }

  async sweepStalePending(olderThanMs: number): Promise<number> {
    const rows = await this.ds.query(
      `WITH swept AS (
         UPDATE payment SET status = 'PENDING_REVERSAL', next_reversal_at = now(),
                last_error = 'PENDING abandonado: el proceso se interrumpió', updated_at = now()
          WHERE status = 'PENDING' AND created_at < now() - make_interval(secs => $1::int / 1000.0)
          RETURNING payment_id, merchant_id, payment_link_id, amount_minor, currency_code, reference, created_at)
       UPDATE idempotency_key k
          SET state = 'COMPLETED', response_status = 202,
              response_body = jsonb_build_object('id', s.payment_id, 'merchantId', s.merchant_id, 'paymentLinkId', s.payment_link_id,
                'amount', s.amount_minor, 'currency', s.currency_code, 'reference', s.reference,
                'status', 'PENDING_REVERSAL', 'declineReason', null, 'responseCode', null,
                'authorizationCode', null, 'createdAt', s.created_at)
         FROM swept s
        WHERE k.payment_id = s.payment_id
       RETURNING s.payment_id`,
      [olderThanMs],
    );
    return rows[1] ?? rows.length;
  }

  /** Expira y deja el rastro en payment_link_status_history en la misma sentencia (CTE). */
  async expireLinks(): Promise<number> {
    const rows = await this.ds.query(
      `WITH expired AS (
         UPDATE payment_link l SET status_code = 'EXPIRED', updated_at = now()
          WHERE l.status_code = 'ACTIVE' AND l.expire_date <= now()
            AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.payment_link_id = l.payment_link_id AND p.status = ANY($1))
          RETURNING l.payment_link_id)
       INSERT INTO payment_link_status_history (payment_link_id, from_status_code, to_status_code, changed_by, reason)
       SELECT payment_link_id, 'ACTIVE', 'EXPIRED', 'system:expire-links', 'expire_date reached' FROM expired
       RETURNING payment_link_id`,
      [LIVE_STATUSES],
    );
    return rows.length;
  }

  async publishOutboxBatch(limit: number, send: (messages: OutgoingMessage[]) => Promise<void>): Promise<number> {
    return this.ds.transaction(async (m) => {
      const rows: any[] = await m.query(
        `SELECT outbox_event_id AS id, topic, msg_key, payload, headers FROM outbox_event
          WHERE published_at IS NULL ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      if (rows.length === 0) return 0;
      // Si Kafka falla, `send` lanza y la transacción hace ROLLBACK: los eventos siguen pendientes.
      await send(
        rows.map((r) => ({
          topic: r.topic,
          key: r.msg_key,
          value: JSON.stringify(r.payload),
          // traceparent (W3C) viene guardado desde la petición original: el worker continúa la misma traza.
          headers: { ...(r.headers ?? {}), 'event-id': r.id, 'content-type': 'application/json', 'schema-version': String(r.payload.schemaVersion) },
        })),
      );
      await m.query(`UPDATE outbox_event SET published_at = now(), attempts = attempts + 1 WHERE outbox_event_id = ANY($1)`, [rows.map((r) => r.id)]);
      return rows.length;
    });
  }

  async listAudit(merchantId: string, limit: number): Promise<Array<Record<string, unknown>>> {
    const rows: any[] = await this.ds.query(
      `SELECT audit_log_id AS id, actor_id, actor_roles, action, resource_type, resource_id, request_id, details, created_at
         FROM audit_log WHERE merchant_id = $1 ORDER BY audit_log_id DESC LIMIT $2`,
      [merchantId, limit],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      actorId: r.actor_id,
      actorRoles: r.actor_roles,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      requestId: r.request_id,
      details: r.details,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
