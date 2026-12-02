import { Inject, Injectable, Logger } from '@nestjs/common';
import { RequestContext } from '../../shared/auth/principal';
import {
  IdempotencyInProgressError,
  IdempotencyKeyReusedError,
  LinkNotPayableError,
  MerchantMismatchError,
  MerchantNotActiveError,
  NotFoundError,
} from '../../shared/domain/errors';
import { Money } from '../../shared/domain/money';
import { Payment, PaymentStatus } from '../domain/payment';
import {
  ACQUIRER,
  AcquirerPort,
  AcquirerTechnicalError,
  AcquirerTimeoutError,
  CLOCK,
  Clock,
  ID_GENERATOR,
  IDEMPOTENCY_CACHE,
  IdempotencyCache,
  IdGenerator,
  MERCHANT_DIRECTORY,
  MerchantDirectory,
  StoredResponse,
  UNIT_OF_WORK,
  UnitOfWork,
} from './ports';
import { toPaymentView } from './payment-view';
import { requestHash } from './request-hash';
import { buildStatusChangedEvent } from './status-event';

export interface CreatePaymentCommand {
  ctx: RequestContext;
  idempotencyKey: string;
  body: {
    merchantId: string;
    amount: number;
    currency: string;
    reference: string;
    cardToken: string;
    paymentLinkId?: string;
  };
}

/** Error de PostgreSQL por violación de un índice único. */
const UNIQUE_VIOLATION = '23505';

/**
 * Caso de uso principal. Tres pasos con fronteras de transacción claras:
 *  1. RESERVAR (tx corta): llave de idempotencia + cobro PENDING. Si dos peticiones
 *     llegan con la misma llave, la PK de PostgreSQL deja pasar solo a una.
 *  2. COBRAR (fuera de tx): nunca se mantiene una transacción abierta mientras se
 *     espera a un tercero; agotaría el pool y alargaría los locks.
 *  3. FINALIZAR (tx corta): estado final + evento en outbox + respuesta guardada.
 */
@Injectable()
export class CreatePaymentUseCase {
  private readonly logger = new Logger(CreatePaymentUseCase.name);

  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(ACQUIRER) private readonly acquirer: AcquirerPort,
    @Inject(IDEMPOTENCY_CACHE) private readonly cache: IdempotencyCache,
    @Inject(MERCHANT_DIRECTORY) private readonly merchants: MerchantDirectory,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
  ) {}

  async execute(cmd: CreatePaymentCommand): Promise<StoredResponse> {
    const { ctx, idempotencyKey, body } = cmd;
    const merchantId = ctx.principal.merchantId;

    // Aislamiento por comercio: el comercio sale del token. Si el body dice otro, se rechaza.
    if (body.merchantId !== merchantId) {
      throw new MerchantMismatchError('El merchantId del cuerpo no corresponde al token');
    }
    const hash = requestHash(body);

    // Atajo: si Redis tiene la respuesta, evitamos ir a la base. Si Redis falla, sigue el flujo normal.
    const cached = await this.cache.get(merchantId, idempotencyKey);
    if (cached) {
      if (cached.requestHash !== hash) throw new IdempotencyKeyReusedError('La llave ya se usó con otro cuerpo');
      return cached.response;
    }

    const merchant = await this.merchants.get(merchantId);
    if (!merchant || merchant.status !== 'ACTIVE') throw new MerchantNotActiveError('Comercio inactivo');

    const amount = Money.of(body.amount, body.currency);
    const now = this.clock.now();
    const payment = Payment.createPending({
      id: this.ids.next(),
      merchantId,
      paymentLinkId: body.paymentLinkId ?? null,
      providerId: merchant.defaultProviderId,
      amount,
      reference: body.reference,
      feeBps: merchant.feeBps,
      now,
    });

    // ---- 1. RESERVAR ----
    const reservation = await this.uow.run(async (tx) => {
      const isNew = await tx.idempotency.reserve(merchantId, idempotencyKey, hash, payment.id);
      if (!isNew) {
        const existing = await tx.idempotency.find(merchantId, idempotencyKey);
        if (!existing) throw new IdempotencyInProgressError('Reintenta en unos segundos');
        if (existing.requestHash !== hash) throw new IdempotencyKeyReusedError('La llave ya se usó con otro cuerpo');
        if (existing.state === 'IN_PROGRESS' || !existing.response) {
          throw new IdempotencyInProgressError('El cobro original sigue en proceso');
        }
        return { replay: existing.response };
      }

      if (payment.paymentLinkId) {
        const link = await tx.links.findByIdForUpdate(merchantId, payment.paymentLinkId);
        if (!link) throw new NotFoundError('Link no encontrado');
        link.assertPayable(amount, now);
      }

      try {
        await tx.payments.insert(payment);
      } catch (e) {
        if ((e as { code?: string }).code === UNIQUE_VIOLATION) {
          throw new LinkNotPayableError('El link ya tiene un cobro en curso o pagado');
        }
        throw e;
      }
      await tx.audit.record({
        merchantId,
        actorId: ctx.principal.subject,
        actorRoles: ctx.principal.roles,
        action: 'payment.created',
        resourceType: 'payment',
        resourceId: payment.id,
        requestId: ctx.requestId,
        details: { amount: amount.amountMinor, currency: amount.currency, paymentLinkId: payment.paymentLinkId },
      });
      return { replay: null };
    });

    if (reservation.replay) {
      await this.cache.set(merchantId, idempotencyKey, { requestHash: hash, response: reservation.replay });
      return reservation.replay;
    }

    // ---- 2. COBRAR (sin transacción abierta) ----
    try {
      const result = await this.acquirer.charge({ paymentId: payment.id, amount, cardToken: body.cardToken });
      if (result.outcome === 'APPROVED') payment.approve(result.acquirerRef, result.authorizationCode, result.responseCode);
      else payment.decline(result.reason, result.responseCode);
    } catch (e) {
      if (e instanceof AcquirerTimeoutError || e instanceof AcquirerTechnicalError) {
        this.logger.warn({ paymentId: payment.id, err: e.message }, 'Resultado desconocido: se agenda reverso');
        payment.markOutcomeUnknown(e.message);
      } else {
        throw e;
      }
    }

    // ---- 3. FINALIZAR ----
    const response: StoredResponse = {
      status: payment.status === PaymentStatus.PENDING_REVERSAL ? 202 : 201,
      body: toPaymentView(payment),
    };
    await this.uow.run(async (tx) => {
      // ORDEN DE LOCKS: primero el link, después el cobro, igual que en la reserva.
      // Si aquí actualizáramos el cobro antes de bloquear el link, un segundo pago del mismo
      // link (que ya tiene el link bloqueado y espera al índice único) formaría un deadlock.
      // Lo encontró la prueba e2e "dos clientes pagan el MISMO link al mismo tiempo".
      if (payment.paymentLinkId) await tx.links.findByIdForUpdate(merchantId, payment.paymentLinkId);

      const saved = await tx.payments.saveTransition(
        payment,
        PaymentStatus.PENDING,
        payment.status === PaymentStatus.PENDING_REVERSAL ? 0 : null,
      );
      if (!saved) throw new Error(`El cobro ${payment.id} cambió de estado durante el procesamiento`);

      if (payment.status === PaymentStatus.APPROVED && payment.paymentLinkId) {
        const marked = await tx.links.markPaid(merchantId, payment.paymentLinkId, payment.id);
        if (!marked) {
          this.logger.error({ paymentId: payment.id }, 'Link no estaba ACTIVE al aprobar');
        } else {
          await tx.links.recordStatusChange({
            linkId: payment.paymentLinkId, from: 'ACTIVE', to: 'PAID',
            changedBy: ctx.principal.subject, reason: `payment ${payment.id} APPROVED`, requestId: ctx.requestId,
          });
          await tx.confirmations.confirm({
            linkId: payment.paymentLinkId,
            paymentId: payment.id,
            providerId: payment.providerId,
            providerReference: payment.acquirerRef!,
            authorizationCode: payment.authorizationCode!,
            amountMinor: payment.amount.amountMinor,
            currency: payment.amount.currency,
            paidAt: this.clock.now(),
          });
        }
      }
      if (payment.shouldPublish) await tx.outbox.add(buildStatusChangedEvent(payment, this.clock.now(), ctx.traceparent));
      await tx.idempotency.complete(merchantId, idempotencyKey, response);
    });

    await this.cache.set(merchantId, idempotencyKey, { requestHash: hash, response });
    return response;
  }
}
