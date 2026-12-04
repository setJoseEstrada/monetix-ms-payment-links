import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { RequestContext } from '../../shared/auth/principal';
import { AppConfig } from '../../shared/config/config';
import { InvalidTransitionError, MerchantNotActiveError, NotFoundError } from '../../shared/domain/errors';
import { Money } from '../../shared/domain/money';
import { APP_CONFIG } from '../../shared/infrastructure/tokens';
import { PaymentLink, PaymentLinkStatus } from '../domain/payment-link';
import { CLOCK, Clock, ID_GENERATOR, IdGenerator, MERCHANT_DIRECTORY, MerchantDirectory, UNIT_OF_WORK, UnitOfWork } from './ports';
import { toLinkView } from './payment-view';

export interface CreateLinkInput {
  amount: number;
  currency: string;
  description: string;
  expiresInMinutes: number;
  additionalInfo?: Record<string, unknown>;
  customer?: { email?: string; telephone?: string };
  dispatch?: { channel: string; recipient: string };
}

@Injectable()
export class PaymentLinkUseCases {
  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(MERCHANT_DIRECTORY) private readonly merchants: MerchantDirectory,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
  ) {}

  /**
   * Crea el link (ACTIVE), su primera fila de historial (NULL -> ACTIVE), el cliente si viene,
   * y el envío pendiente por el canal pedido. Todo en una transacción.
   */
  async create(ctx: RequestContext, input: CreateLinkInput) {
    const merchant = await this.merchants.get(ctx.principal.merchantId);
    if (!merchant || merchant.status !== 'ACTIVE') throw new MerchantNotActiveError('Comercio inactivo');

    const now = this.clock.now();
    // 24 bytes aleatorios = 192 bits: imposible de adivinar o enumerar (a diferencia de un id secuencial).
    const token = randomBytes(24).toString('base64url');
    const customerId = input.customer ? this.ids.next() : null;
    const link = PaymentLink.create({
      id: this.ids.next(),
      merchantId: merchant.id,
      providerId: merchant.defaultProviderId,
      token,
      url: `${this.config.paymentLinkBaseUrl}/${token}`,
      customerId,
      additionalInfo: input.additionalInfo ?? {},
      amount: Money.of(input.amount, input.currency),
      description: input.description,
      expiresAt: new Date(now.getTime() + input.expiresInMinutes * 60_000),
      createdBy: ctx.principal.subject,
      now,
    });

    await this.uow.run(async (tx) => {
      if (customerId) await tx.links.insertCustomer({ id: customerId, merchantId: merchant.id, ...input.customer });
      await tx.links.insert(link);
      await tx.links.recordStatusChange({
        linkId: link.id, from: null, to: PaymentLinkStatus.ACTIVE, changedBy: ctx.principal.subject, reason: 'created', requestId: ctx.requestId,
      });
      if (input.dispatch) await tx.links.insertDispatch({ linkId: link.id, ...input.dispatch });
      await tx.audit.record({
        merchantId: link.merchantId,
        actorId: ctx.principal.subject,
        actorRoles: ctx.principal.roles,
        action: 'payment_link.created',
        resourceType: 'payment_link',
        resourceId: link.id,
        requestId: ctx.requestId,
        details: { amount: input.amount, currency: input.currency, channel: input.dispatch?.channel ?? null },
      });
    });
    return toLinkView(link, now);
  }

  async get(ctx: RequestContext, id: string) {
    const link = await this.uow.run((tx) => tx.links.findById(ctx.principal.merchantId, id));
    if (!link) throw new NotFoundError('Link no encontrado');
    return toLinkView(link, this.clock.now());
  }

  async list(ctx: RequestContext, opts: { status?: PaymentLinkStatus; limit: number }) {
    const items = await this.uow.run((tx) => tx.links.list(ctx.principal.merchantId, opts));
    const now = this.clock.now();
    return { items: items.map((l) => toLinkView(l, now)) };
  }

  async history(ctx: RequestContext, id: string) {
    const items = await this.uow.run((tx) => tx.links.history(ctx.principal.merchantId, id));
    if (!items) throw new NotFoundError('Link no encontrado');
    return { items };
  }

  async cancel(ctx: RequestContext, id: string) {
    const merchantId = ctx.principal.merchantId;
    const now = this.clock.now();
    return this.uow.run(async (tx) => {
      const link = await tx.links.findByIdForUpdate(merchantId, id);
      if (!link) throw new NotFoundError('Link no encontrado');
      if (link.storedStatus === PaymentLinkStatus.CANCELLED) return toLinkView(link, now); // idempotente
      if (await tx.links.hasLivePayment(id)) {
        throw new InvalidTransitionError('El link tiene un cobro en curso o aprobado; cancela el cobro primero');
      }
      link.cancel(now);
      await tx.links.saveCancelled(merchantId, id);
      await tx.links.recordStatusChange({
        linkId: id, from: PaymentLinkStatus.ACTIVE, to: PaymentLinkStatus.CANCELLED, changedBy: ctx.principal.subject, reason: 'cancelled by merchant', requestId: ctx.requestId,
      });
      await tx.audit.record({
        merchantId,
        actorId: ctx.principal.subject,
        actorRoles: ctx.principal.roles,
        action: 'payment_link.cancelled',
        resourceType: 'payment_link',
        resourceId: id,
        requestId: ctx.requestId,
      });
      return toLinkView(link, now);
    });
  }
}
