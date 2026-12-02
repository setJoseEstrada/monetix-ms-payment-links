import { AmountMismatchError, InvalidTransitionError, LinkNotPayableError } from '../../shared/domain/errors';
import { Money } from '../../shared/domain/money';

export enum PaymentLinkStatus {
  ACTIVE = 'ACTIVE',
  PAID = 'PAID',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
}

export interface PaymentLinkProps {
  id: string;
  merchantId: string;
  providerId: number;
  token: string;
  url: string;
  customerId: string | null;
  additionalInfo: Record<string, unknown>;
  amount: Money;
  description: string;
  status: PaymentLinkStatus;
  expiresAt: Date;
  paidPaymentId: string | null;
  createdBy: string;
  createdAt: Date;
}

export class PaymentLink {
  private constructor(private props: PaymentLinkProps) {}

  static create(input: {
    id: string;
    merchantId: string;
    providerId: number;
    token: string;
    url: string;
    customerId: string | null;
    additionalInfo: Record<string, unknown>;
    amount: Money;
    description: string;
    expiresAt: Date;
    createdBy: string;
    now: Date;
  }): PaymentLink {
    if (input.expiresAt.getTime() <= input.now.getTime()) {
      throw new InvalidTransitionError('La expiración debe estar en el futuro');
    }
    return new PaymentLink({ ...input, status: PaymentLinkStatus.ACTIVE, paidPaymentId: null, createdAt: input.now });
  }

  static rehydrate(props: PaymentLinkProps): PaymentLink {
    return new PaymentLink({ ...props });
  }

  get id() { return this.props.id; }
  get merchantId() { return this.props.merchantId; }
  get providerId() { return this.props.providerId; }
  get token() { return this.props.token; }
  get url() { return this.props.url; }
  get customerId() { return this.props.customerId; }
  get additionalInfo() { return this.props.additionalInfo; }
  get amount() { return this.props.amount; }
  get description() { return this.props.description; }
  get expiresAt() { return this.props.expiresAt; }
  get paidPaymentId() { return this.props.paidPaymentId; }
  get createdBy() { return this.props.createdBy; }
  get createdAt() { return this.props.createdAt; }
  get storedStatus() { return this.props.status; }

  /** Si ya venció pero el job aún no corre, se reporta EXPIRED igual. */
  statusAt(now: Date): PaymentLinkStatus {
    if (this.props.status === PaymentLinkStatus.ACTIVE && now.getTime() >= this.props.expiresAt.getTime()) {
      return PaymentLinkStatus.EXPIRED;
    }
    return this.props.status;
  }

  assertPayable(amount: Money, now: Date): void {
    const status = this.statusAt(now);
    if (status !== PaymentLinkStatus.ACTIVE) {
      throw new LinkNotPayableError(`El link está ${status}`);
    }
    if (!this.props.amount.equals(amount)) {
      throw new AmountMismatchError('El monto o la moneda no coinciden con el link');
    }
  }

  cancel(now: Date): void {
    const status = this.statusAt(now);
    if (status !== PaymentLinkStatus.ACTIVE) {
      throw new InvalidTransitionError(`No se puede cancelar un link ${status}`);
    }
    this.props.status = PaymentLinkStatus.CANCELLED;
  }
}
