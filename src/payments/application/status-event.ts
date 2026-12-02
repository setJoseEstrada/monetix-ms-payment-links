import { randomUUID } from 'crypto';
import { childTraceparent } from '../../shared/observability/trace-context';
import { Payment } from '../domain/payment';
import { PAYMENT_STATUS_TOPIC } from './ports';

export const PAYMENT_STATUS_SCHEMA_VERSION = 2;

/**
 * Contrato del evento payment.status-changed v2 (esquema: contracts/payment-status-changed.v2.schema.json).
 *  - eventId único por evento: el consumidor lo usa para no procesar dos veces.
 *  - key = paymentId: Kafka garantiza el orden por cobro (APPROVED llega antes que CANCELLED).
 *  - feeBps: comisión pactada CONGELADA al momento del cobro. El consumidor no consulta la
 *    tabla de comercios: así settlement no depende de la base de payments y un cambio de tarifa
 *    posterior no altera cobros ya hechos.
 *  - traceparent (W3C) va en los HEADERS del mensaje, no en el payload: es metadato de transporte.
 */
export function buildStatusChangedEvent(payment: Payment, occurredAt: Date, traceparent?: string) {
  return {
    aggregateId: payment.id,
    topic: PAYMENT_STATUS_TOPIC,
    key: payment.id,
    headers: { traceparent: traceparent ?? childTraceparent() },
    payload: {
      eventId: randomUUID(),
      eventType: PAYMENT_STATUS_TOPIC,
      schemaVersion: PAYMENT_STATUS_SCHEMA_VERSION,
      paymentId: payment.id,
      merchantId: payment.merchantId,
      status: payment.status,
      amount: payment.amount.amountMinor,
      currency: payment.amount.currency,
      feeBps: payment.feeBps,
      occurredAt: occurredAt.toISOString(),
    },
  };
}
