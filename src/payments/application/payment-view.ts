import { Payment } from '../domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../domain/payment-link';

/** DTO de salida (patrón Mapper). Nunca expone campos internos como last_error. */
export function toPaymentView(p: Payment) {
  return {
    id: p.id,
    merchantId: p.merchantId,
    paymentLinkId: p.paymentLinkId,
    amount: p.amount.amountMinor,
    currency: p.amount.currency,
    reference: p.reference,
    status: p.status,
    declineReason: p.declineReason,
    responseCode: p.responseCode,
    authorizationCode: p.authorizationCode,
    createdAt: p.createdAt.toISOString(),
  };
}
export type PaymentView = ReturnType<typeof toPaymentView>;

export function toLinkView(l: PaymentLink, now: Date) {
  const status: PaymentLinkStatus = l.statusAt(now);
  return {
    id: l.id,
    merchantId: l.merchantId,
    url: l.url,
    amount: l.amount.amountMinor,
    currency: l.amount.currency,
    description: l.description,
    status,
    expiresAt: l.expiresAt.toISOString(),
    paidPaymentId: l.paidPaymentId,
    additionalInfo: l.additionalInfo,
    createdBy: l.createdBy,
    createdAt: l.createdAt.toISOString(),
  };
}
