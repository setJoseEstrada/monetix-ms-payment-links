import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import {
  AcquirerUnavailableError,
  AmountMismatchError,
  DomainError,
  IdempotencyInProgressError,
  IdempotencyKeyReusedError,
  InvalidTransitionError,
  LinkNotPayableError,
  MerchantMismatchError,
  MerchantNotActiveError,
  NotFoundError,
  ValidationError,
} from '../domain/errors';

const STATUS_BY_ERROR = new Map<Function, number>([
  [NotFoundError, 404],
  [InvalidTransitionError, 409],
  [IdempotencyInProgressError, 409],
  [LinkNotPayableError, 409],
  [IdempotencyKeyReusedError, 422],
  [AmountMismatchError, 422],
  [ValidationError, 400],
  [MerchantMismatchError, 403],
  [MerchantNotActiveError, 403],
  [AcquirerUnavailableError, 502],
]);

/**
 * Traduce errores a HTTP con un formato único { error, message, requestId }.
 * Un error inesperado responde 500 genérico: nunca se filtran stack traces ni SQL.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const requestId = String(ctx.getRequest().id ?? '');

    if (exception instanceof DomainError) {
      const status = STATUS_BY_ERROR.get(exception.constructor) ?? 400;
      return res.status(status).json({ error: exception.code, message: exception.message, requestId });
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const message = typeof body === 'string' ? body : (body as { message?: unknown }).message;
      const error = (typeof body === 'object' && (body as { error?: string }).error) || httpCode(status);
      return res.status(status).json({ error: String(error).toUpperCase().replace(/ /g, '_'), message, requestId });
    }
    // Errores 4xx de Express/body-parser (p. ej. cuerpo > 10 kb -> 413, JSON mal formado -> 400).
    const status = (exception as { status?: unknown })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return res.status(status).json({ error: httpCode(status), message: 'Petición inválida', requestId });
    }
    this.logger.error({ err: exception, requestId }, 'Error no controlado');
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Error interno', requestId });
  }
}

function httpCode(status: number): string {
  return ({ 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 413: 'PAYLOAD_TOO_LARGE' } as Record<number, string>)[status] ?? 'ERROR';
}
