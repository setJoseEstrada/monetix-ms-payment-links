import { Inject, Injectable } from '@nestjs/common';
import { RequestContext } from '../../shared/auth/principal';
import { NotFoundError } from '../../shared/domain/errors';
import { MAINTENANCE, MaintenanceStore, UNIT_OF_WORK, UnitOfWork } from './ports';
import { toPaymentView } from './payment-view';

/**
 * Lecturas (lado "query" de un CQRS ligero: mismas tablas, pero sin pasar por el agregado).
 * Toda consulta lleva el merchantId del token: no hay forma de pedir datos de otro comercio.
 */
@Injectable()
export class PaymentQueries {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(MAINTENANCE) private readonly store: MaintenanceStore,
  ) {}

  async getPayment(ctx: RequestContext, id: string) {
    const payment = await this.uow.run((tx) => tx.payments.findById(ctx.principal.merchantId, id));
    // 404 y no 403: no revelamos que el recurso existe en otro comercio.
    if (!payment) throw new NotFoundError('Cobro no encontrado');
    return toPaymentView(payment);
  }

  async listPayments(ctx: RequestContext, limit: number) {
    const items = await this.uow.run((tx) => tx.payments.listByMerchant(ctx.principal.merchantId, limit));
    return { items: items.map(toPaymentView) };
  }

  async listAudit(ctx: RequestContext, limit: number) {
    return { items: await this.store.listAudit(ctx.principal.merchantId, limit) };
  }
}
