import { Money } from '../../../shared/domain/money';
import { Payment, PaymentStatus } from '../../domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../../domain/payment-link';

/*
 * PUERTOS (arquitectura hexagonal). La capa de aplicación define QUÉ necesita;
 * la infraestructura decide CÓMO (PostgreSQL, Redis, Kafka, adquirente simulado).
 * Los tokens permiten inyectarlos en NestJS sin depender de la clase concreta.
 */

// ---------- Adquirente ----------
export const ACQUIRER = Symbol('ACQUIRER');
/** responseCode / authorizationCode siguen ISO 8583 (campos 39 y 38), como los reporta el adquirente. */
export type ChargeResult =
  | { outcome: 'APPROVED'; acquirerRef: string; authorizationCode: string; responseCode: string }
  | { outcome: 'DECLINED'; reason: string; responseCode: string };
export class AcquirerTimeoutError extends Error {}
export class AcquirerTechnicalError extends Error {}
export interface AcquirerPort {
  /** Lanza AcquirerTimeoutError o AcquirerTechnicalError cuando el resultado es desconocido. */
  charge(input: { paymentId: string; amount: Money; cardToken: string }): Promise<ChargeResult>;
  /** Idempotente por paymentId: reversar dos veces no hace daño. */
  reverse(input: { paymentId: string }): Promise<void>;
  /** Cancelación (void) de un cobro aprobado. Idempotente por paymentId. */
  void(input: { paymentId: string; acquirerRef: string }): Promise<void>;
}

// ---------- Persistencia ----------
export interface PaymentRepository {
  insert(payment: Payment): Promise<void>;
  findById(merchantId: string, id: string): Promise<Payment | null>;
  /** UPDATE ... WHERE status = expected. false = otro proceso ganó la carrera. */
  saveTransition(payment: Payment, expected: PaymentStatus, nextReversalInMs?: number | null): Promise<boolean>;
  listByMerchant(merchantId: string, limit: number): Promise<Payment[]>;
}

export interface PaymentLinkRepository {
  insert(link: PaymentLink): Promise<void>;
  findById(merchantId: string, id: string): Promise<PaymentLink | null>;
  /** SELECT ... FOR UPDATE: serializa a quienes intentan pagar el mismo link. */
  findByIdForUpdate(merchantId: string, id: string): Promise<PaymentLink | null>;
  list(merchantId: string, opts: { status?: PaymentLinkStatus; limit: number }): Promise<PaymentLink[]>;
  markPaid(merchantId: string, id: string, paymentId: string): Promise<boolean>;
  saveCancelled(merchantId: string, id: string): Promise<boolean>;
  hasLivePayment(id: string): Promise<boolean>;
  /** payment_link_status_history: cada transición del link queda registrada (de -> a, quién, por qué). */
  recordStatusChange(change: LinkStatusChange): Promise<void>;
  history(merchantId: string, id: string): Promise<LinkStatusChange[] | null>;
  insertCustomer(c: { id: string; merchantId: string; email?: string; telephone?: string }): Promise<void>;
  insertDispatch(d: { linkId: string; channel: string; recipient: string }): Promise<void>;
}

export interface LinkStatusChange {
  linkId: string;
  from: string | null;
  to: string;
  changedBy: string;
  reason?: string | null;
  requestId?: string | null;
  changedAt?: string;
}

/** payment_confirmation: el comprobante del pago de un link. */
export interface ConfirmationRepository {
  confirm(c: {
    linkId: string;
    paymentId: string;
    providerId: number;
    providerReference: string;
    authorizationCode: string;
    amountMinor: number;
    currency: string;
    paidAt: Date;
  }): Promise<void>;
  /** Cancelación del cobro -> la confirmación pasa a REVERSED. */
  markReversed(paymentId: string): Promise<boolean>;
}

export type StoredResponse = { status: number; body: unknown };
export type IdempotencyRecord = {
  requestHash: string;
  state: 'IN_PROGRESS' | 'COMPLETED';
  response: StoredResponse | null;
};
export interface IdempotencyRepository {
  /** INSERT ... ON CONFLICT DO NOTHING. true = la llave es nueva y es nuestra. */
  reserve(merchantId: string, key: string, requestHash: string, paymentId: string): Promise<boolean>;
  find(merchantId: string, key: string): Promise<IdempotencyRecord | null>;
  complete(merchantId: string, key: string, response: StoredResponse): Promise<void>;
}

export interface OutboxRepository {
  add(event: { aggregateId: string; topic: string; key: string; payload: Record<string, unknown>; headers?: Record<string, string> }): Promise<void>;
}

export interface AuditEntry {
  merchantId: string;
  actorId: string;
  actorRoles: string[];
  action: string;
  resourceType: string;
  resourceId: string;
  requestId: string;
  details?: Record<string, unknown>;
}
export interface AuditRepository {
  record(entry: AuditEntry): Promise<void>;
}

/** Unit of Work: todo lo que se hace dentro de `run` se confirma o se revierte junto. */
export const UNIT_OF_WORK = Symbol('UNIT_OF_WORK');
export interface TransactionContext {
  payments: PaymentRepository;
  links: PaymentLinkRepository;
  idempotency: IdempotencyRepository;
  outbox: OutboxRepository;
  audit: AuditRepository;
  confirmations: ConfirmationRepository;
}
export interface UnitOfWork {
  run<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T>;
}

// ---------- Redis (atajos, nunca la garantía) ----------
export const IDEMPOTENCY_CACHE = Symbol('IDEMPOTENCY_CACHE');
export interface IdempotencyCache {
  get(merchantId: string, key: string): Promise<{ requestHash: string; response: StoredResponse } | null>;
  set(merchantId: string, key: string, value: { requestHash: string; response: StoredResponse }): Promise<void>;
}

export const MERCHANT_DIRECTORY = Symbol('MERCHANT_DIRECTORY');
export interface MerchantInfo {
  id: string;
  name: string;
  feeBps: number;
  status: 'ACTIVE' | 'SUSPENDED';
  defaultProviderId: number;
}
export interface MerchantDirectory {
  get(merchantId: string): Promise<MerchantInfo | null>;
}

// ---------- Mensajería ----------
export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export interface OutgoingMessage {
  topic: string;
  key: string;
  value: string;
  headers: Record<string, string>;
}
export interface EventPublisher {
  publish(messages: OutgoingMessage[]): Promise<void>;
}

// ---------- Reloj e identificadores (inyectables para pruebas) ----------
export const CLOCK = Symbol('CLOCK');
export interface Clock {
  now(): Date;
}
export const ID_GENERATOR = Symbol('ID_GENERATOR');
export interface IdGenerator {
  next(): string;
}

export const PAYMENT_STATUS_TOPIC = 'payment.status-changed';

// ---------- Jobs de mantenimiento (consultas que no son de un solo agregado) ----------
export const MAINTENANCE = Symbol('MAINTENANCE');
export interface MaintenanceStore {
  /** Reclama reversos vencidos con FOR UPDATE SKIP LOCKED y les pone un "lease" para que nadie más los tome. */
  claimReversals(limit: number, leaseMs: number): Promise<Payment[]>;
  /** Cobros PENDING abandonados (el proceso murió entre cobrar y guardar) -> PENDING_REVERSAL. */
  sweepStalePending(olderThanMs: number): Promise<number>;
  /** Links ACTIVE vencidos y sin cobro vivo -> EXPIRED. */
  expireLinks(): Promise<number>;
  /** Toma eventos pendientes del outbox, ejecuta `send` y los marca publicados en la misma tx. */
  publishOutboxBatch(limit: number, send: (messages: OutgoingMessage[]) => Promise<void>): Promise<number>;
  listAudit(merchantId: string, limit: number): Promise<Array<Record<string, unknown>>>;
}
