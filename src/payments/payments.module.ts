import { Module } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppConfig } from '../shared/config/config';
import { APP_CONFIG } from '../shared/infrastructure/tokens';
import { CancelPaymentUseCase } from './application/cancel-payment.use-case';
import { CreatePaymentUseCase } from './application/create-payment.use-case';
import { PaymentLinkUseCases } from './application/payment-link.use-cases';
import { PaymentQueries } from './application/payment-queries.use-case';
import {
  ACQUIRER,
  CLOCK,
  EVENT_PUBLISHER,
  ID_GENERATOR,
  IDEMPOTENCY_CACHE,
  MAINTENANCE,
  MERCHANT_DIRECTORY,
  UNIT_OF_WORK,
} from './application/ports';
import { ProcessReversalsUseCase } from './application/process-reversals.use-case';
import { SimulatedAcquirer } from './infrastructure/acquirer/simulated-acquirer';
import { AuditController, HealthController, PaymentLinksController, PaymentsController } from './infrastructure/http/controllers';
import { BackgroundJobs } from './infrastructure/jobs/background-jobs';
import { KafkaEventPublisher } from './infrastructure/kafka/kafka-event-publisher';
import { PgMaintenanceStore } from './infrastructure/persistence/pg-maintenance.store';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work';
import { CachedMerchantDirectory, RedisIdempotencyCache } from './infrastructure/redis/redis-adapters';

/**
 * Composition root del contexto "payments": aquí, y solo aquí, se decide qué adaptador
 * implementa cada puerto. Cambiar el adquirente simulado por uno real es cambiar UNA línea.
 */
@Module({
  controllers: [PaymentsController, PaymentLinksController, AuditController, HealthController],
  providers: [
    CreatePaymentUseCase,
    CancelPaymentUseCase,
    ProcessReversalsUseCase,
    PaymentLinkUseCases,
    PaymentQueries,
    BackgroundJobs,
    SimulatedAcquirer,
    { provide: ACQUIRER, useExisting: SimulatedAcquirer },
    { provide: UNIT_OF_WORK, useClass: PgUnitOfWork },
    { provide: MAINTENANCE, useClass: PgMaintenanceStore },
    { provide: IDEMPOTENCY_CACHE, useClass: RedisIdempotencyCache },
    { provide: MERCHANT_DIRECTORY, useClass: CachedMerchantDirectory },
    { provide: EVENT_PUBLISHER, useClass: KafkaEventPublisher },
    { provide: CLOCK, useValue: { now: () => new Date() } },
    { provide: ID_GENERATOR, useValue: { next: () => randomUUID() } },
    { provide: 'REVERSAL_MAX_ATTEMPTS', inject: [APP_CONFIG], useFactory: (c: AppConfig) => c.reversalMaxAttempts },
  ],
})
export class PaymentsModule {}
