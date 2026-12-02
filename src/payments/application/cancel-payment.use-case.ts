import { Inject, Injectable } from '@nestjs/common';
import { RequestContext } from '../../shared/auth/principal';
import { AcquirerUnavailableError, InvalidTransitionError, NotFoundError } from '../../shared/domain/errors';
import { PaymentStatus } from '../domain/payment';
import { ACQUIRER, AcquirerPort, CLOCK, Clock, UNIT_OF_WORK, UnitOfWork } from './ports';
import { toPaymentView } from './payment-view';
import { buildStatusChangedEvent } from './status-event';

/**
 * CANCELACIÓN (void): la pide el comercio sobre un cobro APPROVED.
 * Diferente del REVERSO, que lo dispara el sistema cuando no sabe si se cobró.
 * Idempotente: cancelar algo ya cancelado responde el mismo resultado.
 */
@Injectable()
export class CancelPaymentUseCase {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(ACQUIRER) private readonly acquirer: AcquirerPort,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async execute(ctx: RequestContext, paymentId: string) {
    const merchantId = ctx.principal.merchantId;
    const payment = await this.uow.run((tx) => tx.payments.findById(merchantId, paymentId));
    if (!payment) throw new NotFoundError('Cobro no encontrado');
    if (payment.status === PaymentStatus.CANCELLED) return toPaymentView(payment);
    if (payment.status !== PaymentStatus.APPROVED) {
      throw new InvalidTransitionError(`Solo se cancela un cobro APPROVED; está ${payment.status}`);
    }

    try {
      await this.acquirer.void({ paymentId: payment.id, acquirerRef: payment.acquirerRef ?? '' });
    } catch (e) {
      // El estado no cambia: el comercio puede reintentar la cancelación con seguridad.
      throw new AcquirerUnavailableError(`El adquirente no confirmó la cancelación: ${(e as Error).message}`);
    }

    payment.cancel();
    return this.uow.run(async (tx) => {
      const saved = await tx.payments.saveTransition(payment, PaymentStatus.APPROVED);
      if (!saved) {
        // Otra petición canceló primero: devolvemos el estado real.
        const current = await tx.payments.findById(merchantId, paymentId);
        return toPaymentView(current!);
      }
      await tx.outbox.add(buildStatusChangedEvent(payment, this.clock.now(), ctx.traceparent));
      // Si el cobro pagó un link, su comprobante pasa a REVERSED. El link se queda PAID
      // (estado final): el comercio genera uno nuevo si quiere volver a cobrar.
      await tx.confirmations.markReversed(payment.id);
      await tx.audit.record({
        merchantId,
        actorId: ctx.principal.subject,
        actorRoles: ctx.principal.roles,
        action: 'payment.cancelled',
        resourceType: 'payment',
        resourceId: payment.id,
        requestId: ctx.requestId,
      });
      return toPaymentView(payment);
    });
  }
}
