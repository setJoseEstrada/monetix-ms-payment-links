import { InvalidTransitionError } from '../../shared/domain/errors';
import { Money } from '../../shared/domain/money';

export enum PaymentStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  DECLINED = 'DECLINED',
  PENDING_REVERSAL = 'PENDING_REVERSAL',
  REVERSED = 'REVERSED',
  REVERSAL_FAILED = 'REVERSAL_FAILED',
  CANCELLED = 'CANCELLED',
}

/**
 * Máquina de estados como tabla (patrón State, versión declarativa).
 * Cualquier transición que no esté aquí es un bug y lanza error.
 */
const ALLOWED: Record<PaymentStatus, readonly PaymentStatus[]> = {
  [PaymentStatus.PENDING]: [PaymentStatus.APPROVED, PaymentStatus.DECLINED, PaymentStatus.PENDING_REVERSAL],
  [PaymentStatus.PENDING_REVERSAL]: [PaymentStatus.REVERSED, PaymentStatus.REVERSAL_FAILED],
  [PaymentStatus.APPROVED]: [PaymentStatus.CANCELLED],
  [PaymentStatus.DECLINED]: [],
  [PaymentStatus.REVERSED]: [],
  [PaymentStatus.REVERSAL_FAILED]: [],
  [PaymentStatus.CANCELLED]: [],
};

/** Estados que se publican en payment.status-changed. */
const PUBLISHED: ReadonlySet<PaymentStatus> = new Set([
  PaymentStatus.APPROVED,
  PaymentStatus.DECLINED,
  PaymentStatus.REVERSED,
  PaymentStatus.CANCELLED,
]);

/** Un link solo admite un cobro "vivo" a la vez (ver índice one_live_payment_per_link). */
export const LIVE_STATUSES: readonly PaymentStatus[] = [
  PaymentStatus.PENDING,
  PaymentStatus.APPROVED,
  PaymentStatus.PENDING_REVERSAL,
];

export interface PaymentProps {
  id: string;
  merchantId: string;
  paymentLinkId: string | null;
  providerId: number;
  amount: Money;
  reference: string;
  status: PaymentStatus;
  declineReason: string | null;
  acquirerRef: string | null;
  /** ISO 8583 campo 39. */
  responseCode: string | null;
  /** ISO 8583 campo 38. */
  authorizationCode: string | null;
  reversalAttempts: number;
  lastError: string | null;
  /** Comisión del comercio CONGELADA al crear el cobro (puntos base). Si después cambia, este cobro no se ve afectado. */
  feeBps: number;
  createdAt: Date;
}

/** Entidad / raíz de agregado. No sabe de TypeORM, HTTP ni Kafka. */
export class Payment {
  private constructor(private props: PaymentProps) {}

  static createPending(input: {
    id: string;
    merchantId: string;
    paymentLinkId: string | null;
    providerId: number;
    amount: Money;
    reference: string;
    feeBps: number;
    now: Date;
  }): Payment {
    return new Payment({
      ...input,
      status: PaymentStatus.PENDING,
      declineReason: null,
      acquirerRef: null,
      responseCode: null,
      authorizationCode: null,
      reversalAttempts: 0,
      lastError: null,
      createdAt: input.now,
    });
  }

  static rehydrate(props: PaymentProps): Payment {
    return new Payment({ ...props });
  }

  get id() { return this.props.id; }
  get merchantId() { return this.props.merchantId; }
  get paymentLinkId() { return this.props.paymentLinkId; }
  get providerId() { return this.props.providerId; }
  get amount() { return this.props.amount; }
  get reference() { return this.props.reference; }
  get status() { return this.props.status; }
  get declineReason() { return this.props.declineReason; }
  get acquirerRef() { return this.props.acquirerRef; }
  get responseCode() { return this.props.responseCode; }
  get authorizationCode() { return this.props.authorizationCode; }
  get reversalAttempts() { return this.props.reversalAttempts; }
  get lastError() { return this.props.lastError; }
  get feeBps() { return this.props.feeBps; }
  get createdAt() { return this.props.createdAt; }

  get shouldPublish(): boolean {
    return PUBLISHED.has(this.props.status);
  }

  approve(acquirerRef: string, authorizationCode = '', responseCode = '00'): void {
    this.transitionTo(PaymentStatus.APPROVED);
    this.props.acquirerRef = acquirerRef;
    this.props.authorizationCode = authorizationCode || null;
    this.props.responseCode = responseCode;
  }

  decline(reason: string, responseCode: string | null = null): void {
    this.transitionTo(PaymentStatus.DECLINED);
    this.props.declineReason = reason;
    this.props.responseCode = responseCode;
  }

  /** Timeout o error 5xx: NO sabemos si se cobró. Nunca se reintenta el cargo: se reversa. */
  markOutcomeUnknown(error: string): void {
    this.transitionTo(PaymentStatus.PENDING_REVERSAL);
    this.props.lastError = error;
  }

  reversed(): void {
    this.transitionTo(PaymentStatus.REVERSED);
  }

  reversalAttemptFailed(error: string, maxAttempts: number): 'RETRY' | 'GAVE_UP' {
    this.assertStatus(PaymentStatus.PENDING_REVERSAL);
    this.props.reversalAttempts += 1;
    this.props.lastError = error;
    if (this.props.reversalAttempts >= maxAttempts) {
      this.transitionTo(PaymentStatus.REVERSAL_FAILED);
      return 'GAVE_UP';
    }
    return 'RETRY';
  }

  /** Cancelación (void): la pide el comercio sobre un cobro aprobado. */
  cancel(): void {
    this.transitionTo(PaymentStatus.CANCELLED);
  }

  private assertStatus(expected: PaymentStatus): void {
    if (this.props.status !== expected) {
      throw new InvalidTransitionError(`Se esperaba ${expected} y el cobro está en ${this.props.status}`);
    }
  }

  private transitionTo(next: PaymentStatus): void {
    if (!ALLOWED[this.props.status].includes(next)) {
      throw new InvalidTransitionError(`No se puede pasar de ${this.props.status} a ${next}`);
    }
    this.props.status = next;
  }
}
