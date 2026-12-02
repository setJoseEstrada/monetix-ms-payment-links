import { Global, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import Redis from 'ioredis';
import { Kafka, logLevel } from 'kafkajs';
import { DataSource } from 'typeorm';
import { AppConfig, loadConfig } from '../config/config';
import { AppSecrets, secretsProviderFor } from '../secrets/secrets';
import { initDataSource } from './database';
import { APP_CONFIG, APP_SECRETS, DATA_SOURCE, KAFKA, REDIS } from './tokens';

/** Clientes compartidos (patrón Singleton administrado por el contenedor de NestJS). */
@Global()
@Module({
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig() },
    {
      provide: APP_SECRETS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => secretsProviderFor(config).load(),
    },
    {
      provide: DATA_SOURCE,
      inject: [APP_CONFIG, APP_SECRETS],
      useFactory: (config: AppConfig, secrets: AppSecrets) => initDataSource(config, secrets),
    },
    {
      provide: REDIS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => {
        const client = new Redis(config.redisUrl, {
          maxRetriesPerRequest: 1, // si Redis no responde, fallamos rápido y seguimos con PostgreSQL
          enableOfflineQueue: false,
          lazyConnect: false,
        });
        client.on('error', (e) => new Logger('Redis').warn(`Redis no disponible: ${e.message}`));
        return client;
      },
    },
    {
      provide: KAFKA,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        new Kafka({ clientId: 'monetix-ms-payment-links', brokers: config.kafkaBrokers, logLevel: logLevel.WARN }),
    },
  ],
  exports: [APP_CONFIG, APP_SECRETS, DATA_SOURCE, REDIS, KAFKA],
})
export class InfrastructureModule implements OnApplicationShutdown {
  constructor(
    @Inject(DATA_SOURCE) private readonly ds: DataSource,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    this.redis.disconnect();
    if (this.ds.isInitialized) await this.ds.destroy();
  }
}
