import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AppConfig } from '../../../shared/config/config';
import { APP_CONFIG } from '../../../shared/infrastructure/tokens';
import { EVENT_PUBLISHER, EventPublisher, MAINTENANCE, MaintenanceStore } from '../../application/ports';
import { ProcessReversalsUseCase } from '../../application/process-reversals.use-case';

/**
 * Jobs periódicos. Son seguros con N réplicas porque cada uno reclama trabajo con
 * FOR UPDATE SKIP LOCKED. Si JOBS_ENABLED=false (pruebas) no arrancan y se invocan a mano.
 */
@Injectable()
export class BackgroundJobs implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(BackgroundJobs.name);
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<string>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MAINTENANCE) private readonly store: MaintenanceStore,
    @Inject(EVENT_PUBLISHER) private readonly publisher: EventPublisher,
    private readonly reversals: ProcessReversalsUseCase,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.jobsEnabled) return;
    this.every('outbox-relay', 500, () => this.relayOutbox());
    this.every('reversals', 2_000, () => this.reversals.runOnce());
    this.every('stale-pending', 30_000, () => this.store.sweepStalePending(2 * 60_000));
    this.every('expire-links', 30_000, () => this.store.expireLinks());
  }

  /** Publica en lotes hasta vaciar el outbox. */
  async relayOutbox(): Promise<number> {
    let total = 0;
    for (;;) {
      const sent = await this.store.publishOutboxBatch(100, (msgs) => this.publisher.publish(msgs));
      total += sent;
      if (sent < 100) return total;
    }
  }

  private every(name: string, ms: number, fn: () => Promise<unknown>) {
    const t = setInterval(async () => {
      if (this.running.has(name)) return; // no se enciman ejecuciones del mismo job
      this.running.add(name);
      try {
        await fn();
      } catch (e) {
        this.logger.warn(`Job ${name} falló: ${(e as Error).message}`);
      } finally {
        this.running.delete(name);
      }
    }, ms);
    this.timers.push(t);
  }

  onApplicationShutdown() {
    this.timers.forEach(clearInterval);
  }
}
