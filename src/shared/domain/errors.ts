/**
 * Errores de negocio. El dominio no conoce HTTP: cada error trae un `code` estable
 * y el filtro de excepciones (capa HTTP) decide el status. Patrón: Exception Translation.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NotFoundError extends DomainError {
  readonly code = 'NOT_FOUND';
}
export class InvalidTransitionError extends DomainError {
  readonly code = 'INVALID_STATE_TRANSITION';
}
export class IdempotencyKeyReusedError extends DomainError {
  readonly code = 'IDEMPOTENCY_KEY_REUSED';
}
export class IdempotencyInProgressError extends DomainError {
  readonly code = 'IDEMPOTENCY_IN_PROGRESS';
}
export class MerchantMismatchError extends DomainError {
  readonly code = 'MERCHANT_MISMATCH';
}
export class MerchantNotActiveError extends DomainError {
  readonly code = 'MERCHANT_NOT_ACTIVE';
}
export class LinkNotPayableError extends DomainError {
  readonly code = 'LINK_NOT_PAYABLE';
}
export class AmountMismatchError extends DomainError {
  readonly code = 'AMOUNT_MISMATCH';
}
export class AcquirerUnavailableError extends DomainError {
  readonly code = 'ACQUIRER_UNAVAILABLE';
}
export class ValidationError extends DomainError {
  readonly code = 'VALIDATION_ERROR';
}
