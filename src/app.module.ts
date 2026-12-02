import { Module } from '@nestjs/common';
import { PaymentsModule } from './payments/payments.module';
import { AuthModule } from './shared/auth/auth.module';
import { AppLoggerModule } from './shared/http/logging.module';
import { InfrastructureModule } from './shared/infrastructure/infrastructure.module';

/** Proceso 1: API de pagos + relay del outbox + jobs (reversos, expiración). */
@Module({ imports: [AppLoggerModule, InfrastructureModule, AuthModule, PaymentsModule] })
export class AppModule {}
