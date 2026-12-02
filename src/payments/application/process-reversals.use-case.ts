import { Inject, Injectable, Logger } from '@nestjs/common';
import { PaymentStatus } from '../domain/payment';
import { reversalBackoffMs } from '../domain/reversal-policy';
import { ACQUIRER, AcquirerPort, CLOCK, Clock, MAINTENANCE, MaintenanceStore, UNIT_OF_WORK, UnitOfWork } from './ports';
import { buildStatusChangedEvent } from './status-event';

export interface ReversalRunResult {
  claimed: number;
  reversed: number;
  retried: number;
  gaveUp: number;
}

/**
 * Worker de reversos. Seguro con varias réplicas: cada una reclama filas distintas
 * gracias a FOR UPDATE SKIP LOCKED + lease, y el reverso del adquirente es idempotente.
 */
@Injectable()
export class ProcessReversalsUseCase {
  private readonly logger = new Logger(ProcessReversalsUseCase.name);

  constructor(
    @Inject(MAINTENANCE) private readonly store: MaintenanceStore,
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(ACQUIRER) private readonly acquirer: AcquirerPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject('REVERSAL_MAX_ATTEMPTS') private readonly maxAttempts: number,
  ) {}

  async runOnce(batchSize = 10): Promise<ReversalRunResult> {
    const result: ReversalRunResult = { claimed: 0, reversed: 0, retried: 0, gaveUp: 0 };
    const claimed = await this.store.claimReversals(batchSize, 30_000);
    result.claimed = claimed.length;

    for (const payment of claimed) {
      try {
        await this.acquirer.reverse({ paymentId: payment.id });
        payment.reversed();
        await this.uow.run(async (tx) => {
          if (await tx.payments.saveTransition(payment, PaymentStatus.PENDING_REVERSAL)) {
            await tx.outbox.add(buildStatusChangedEvent(payment, this.clock.now()));
          }
        });
        result.reversed++;
      } catch (e) {
        const decision = payment.reversalAttemptFailed((e as Error).message, this.maxAttempts);
        const delay = decision === 'RETRY' ? reversalBackoffMs(payment.reversalAttempts) : null;
        await this.uow.run((tx) => tx.payments.saveTransition(payment, PaymentStatus.PENDING_REVERSAL, delay));
        if (decision === 'GAVE_UP') {
          // En producción: alerta a operaciones (PagerDuty) para conciliación manual.
          this.logger.error({ paymentId: payment.id, attempts: payment.reversalAttempts }, 'REVERSAL_FAILED: requiere revisión manual');
          result.gaveUp++;
        } else {
          result.retried++;
        }
      }
    }
    return result;
  }
}
