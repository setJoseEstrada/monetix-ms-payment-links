import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { DATA_SOURCE } from '../../../shared/infrastructure/tokens';
import { TransactionContext, UnitOfWork } from '../../application/ports';
import {
  PgAuditRepository,
  PgConfirmationRepository,
  PgIdempotencyRepository,
  PgOutboxRepository,
  PgPaymentLinkRepository,
  PgPaymentRepository,
} from './pg-repositories';

const DEADLOCK = '40P01';
const MAX_ATTEMPTS = 3;

/**
 * Unit of Work sobre DataSource.transaction: BEGIN -> work -> COMMIT, o ROLLBACK si algo lanza.
 * Red de seguridad: si PostgreSQL aborta por deadlock, la transacción completa se repite
 * (es seguro porque dentro solo hay escrituras a la base, nunca llamadas a terceros).
 */
@Injectable()
export class PgUnitOfWork implements UnitOfWork {
  constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource) {}

  async run<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.once(work);
      } catch (e) {
        if ((e as { code?: string }).code !== DEADLOCK || attempt >= MAX_ATTEMPTS) throw e;
      }
    }
  }

  private once<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return this.ds.transaction((manager) =>
      work({
        payments: new PgPaymentRepository(manager),
        links: new PgPaymentLinkRepository(manager),
        idempotency: new PgIdempotencyRepository(manager),
        outbox: new PgOutboxRepository(manager),
        audit: new PgAuditRepository(manager),
        confirmations: new PgConfirmationRepository(manager),
      }),
    );
  }
}
