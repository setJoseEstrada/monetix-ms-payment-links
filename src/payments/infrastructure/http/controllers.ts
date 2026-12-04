import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Ctx, Public, RequirePermissions } from '../../../shared/auth/decorators';
import { RequestContext } from '../../../shared/auth/principal';
import { CancelPaymentUseCase } from '../../application/cancel-payment.use-case';
import { CreatePaymentUseCase } from '../../application/create-payment.use-case';
import { PaymentLinkUseCases } from '../../application/payment-link.use-cases';
import { PaymentQueries } from '../../application/payment-queries.use-case';
import { CreatePaymentDto, CreatePaymentLinkDto, ListQueryDto } from './dto';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Adaptadores de ENTRADA (HTTP). Solo traducen HTTP <-> caso de uso: sin reglas de negocio.
 * Cada endpoint declara el permiso que necesita; el comercio sale siempre del token.
 */
@Controller('v1/payments')
export class PaymentsController {
  constructor(
    private readonly createPayment: CreatePaymentUseCase,
    private readonly cancelPayment: CancelPaymentUseCase,
    private readonly queries: PaymentQueries,
  ) {}

  @Post()
  @RequirePermissions('payments:create')
  async create(
    @Ctx() ctx: RequestContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: CreatePaymentDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!idempotencyKey || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new BadRequestException('El header Idempotency-Key es obligatorio (8-64 caracteres alfanuméricos, - o _)');
    }
    const result = await this.createPayment.execute({ ctx, idempotencyKey, body });
    res.status(result.status);
    return result.body;
  }

  @Get()
  @RequirePermissions('payments:read')
  list(@Ctx() ctx: RequestContext, @Query() q: ListQueryDto) {
    return this.queries.listPayments(ctx, q.limit);
  }

  @Get(':id')
  @RequirePermissions('payments:read')
  get(@Ctx() ctx: RequestContext, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.queries.getPayment(ctx, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions('payments:cancel')
  cancel(@Ctx() ctx: RequestContext, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.cancelPayment.execute(ctx, id);
  }
}

@Controller('v1/payment-links')
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinkUseCases) {}

  @Post()
  @RequirePermissions('links:create')
  create(@Ctx() ctx: RequestContext, @Body() body: CreatePaymentLinkDto) {
    return this.links.create(ctx, body);
  }

  @Get()
  @RequirePermissions('links:read')
  list(@Ctx() ctx: RequestContext, @Query() q: ListQueryDto) {
    return this.links.list(ctx, { status: q.status, limit: q.limit });
  }

  @Get(':id')
  @RequirePermissions('links:read')
  get(@Ctx() ctx: RequestContext, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.links.get(ctx, id);
  }

  /** Historial de estados (payment_link_status_history). */
  @Get(':id/history')
  @RequirePermissions('links:read')
  history(@Ctx() ctx: RequestContext, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.links.history(ctx, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions('links:cancel')
  cancel(@Ctx() ctx: RequestContext, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.links.cancel(ctx, id);
  }
}

@Controller('v1/audit-logs')
export class AuditController {
  constructor(private readonly queries: PaymentQueries) {}

  @Get()
  @RequirePermissions('audit:read')
  list(@Ctx() ctx: RequestContext, @Query() q: ListQueryDto) {
    return this.queries.listAudit(ctx, q.limit);
  }
}

@Controller('health')
export class HealthController {
  @Get()
  @Public()
  health() {
    return { status: 'ok' };
  }
}
