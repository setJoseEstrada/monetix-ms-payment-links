import { Money } from '../../../shared/domain/money';
import { Payment, PaymentStatus } from '../../domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../../domain/payment-link';

/** Fila de BD (snake_case) -> entidad de dominio (camelCase). Patrón Data Mapper. */
export function rowToPayment(r: any): Payment {
  return Payment.rehydrate({
    id: r.payment_id,
    merchantId: r.merchant_id,
    paymentLinkId: r.payment_link_id,
    providerId: Number(r.provider_id),
    amount: Money.of(Number(r.amount_minor), r.currency_code),
    reference: r.reference,
    status: r.status as PaymentStatus,
    declineReason: r.decline_reason,
    acquirerRef: r.provider_payment_reference,
    responseCode: r.response_code,
    authorizationCode: r.authorization_code,
    reversalAttempts: Number(r.reversal_attempts),
    lastError: r.last_error,
    feeBps: Number(r.fee_bps),
    createdAt: new Date(r.created_at),
  });
}

export function rowToLink(r: any): PaymentLink {
  return PaymentLink.rehydrate({
    id: r.payment_link_id,
    merchantId: r.merchant_id,
    providerId: Number(r.provider_id),
    token: r.token,
    url: r.url,
    customerId: r.customer_id,
    additionalInfo: r.additional_info ?? {},
    amount: Money.of(Number(r.amount_minor), r.currency_code),
    description: r.description,
    status: r.status_code as PaymentLinkStatus,
    expiresAt: new Date(r.expire_date),
    paidPaymentId: r.paid_payment_id,
    createdBy: r.created_by_user_id,
    createdAt: new Date(r.created_at),
  });
}
