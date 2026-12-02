import { Payment, PaymentStatus } from '../../src/payments/domain/payment';
import { PaymentLink, PaymentLinkStatus } from '../../src/payments/domain/payment-link';
import {
  AuditEntry,
  IdempotencyCache,
  IdempotencyRecord,
  LinkStatusChange,
  MerchantDirectory,
  StoredResponse,
  TransactionContext,
  UnitOfWork,
} from '../../src/payments/application/ports';

/**
 * Adaptadores en memoria para probar casos de uso sin PostgreSQL (la ventaja de los puertos).
 * La concurrencia real (PK, SKIP LOCKED, índices parciales) se prueba en e2e contra PostgreSQL.
 */
export class InMemoryDb {
  payments = new Map<string, Payment>();
  links = new Map<string, PaymentLink>();
  idem = new Map<string, IdempotencyRecord & { paymentId: string }>();
  outbox: Array<{ topic: string; key: string; payload: Record<string, unknown> }> = [];
  audit: AuditEntry[] = [];
  history: LinkStatusChange[] = [];
  confirmations = new Map<string, string>();
}

export class InMemoryUnitOfWork implements UnitOfWork {
  constructor(readonly db = new InMemoryDb()) {}

  async run<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> {
    const db = this.db;
    const k = (m: string, key: string) => `${m}:${key}`;
    return work({
      payments: {
        insert: async (p) => void db.payments.set(p.id, p),
        findById: async (m, id) => {
          const p = db.payments.get(id);
          return p && p.merchantId === m ? p : null;
        },
        saveTransition: async (p, _expected) => {
          db.payments.set(p.id, p);
          return true;
        },
        listByMerchant: async (m) => [...db.payments.values()].filter((p) => p.merchantId === m),
      },
      links: {
        insert: async (l) => void db.links.set(l.id, l),
        findById: async (m, id) => (db.links.get(id)?.merchantId === m ? db.links.get(id)! : null),
        findByIdForUpdate: async (m, id) => (db.links.get(id)?.merchantId === m ? db.links.get(id)! : null),
        list: async (m) => [...db.links.values()].filter((l) => l.merchantId === m),
        markPaid: async () => true,
        saveCancelled: async () => true,
        recordStatusChange: async (c) => void db.history.push(c),
        history: async (_m, id) => db.history.filter((h) => h.linkId === id),
        insertCustomer: async () => {},
        insertDispatch: async () => {},
        hasLivePayment: async (id) =>
          [...db.payments.values()].some(
            (p) => p.paymentLinkId === id && [PaymentStatus.PENDING, PaymentStatus.APPROVED, PaymentStatus.PENDING_REVERSAL].includes(p.status),
          ),
      },
      idempotency: {
        reserve: async (m, key, requestHash, paymentId) => {
          if (db.idem.has(k(m, key))) return false;
          db.idem.set(k(m, key), { requestHash, state: 'IN_PROGRESS', response: null, paymentId });
          return true;
        },
        find: async (m, key) => db.idem.get(k(m, key)) ?? null,
        complete: async (m, key, response) => {
          const r = db.idem.get(k(m, key))!;
          db.idem.set(k(m, key), { ...r, state: 'COMPLETED', response });
        },
      },
      outbox: { add: async (e) => void db.outbox.push(e) },
      audit: { record: async (a) => void db.audit.push(a) },
      confirmations: {
        confirm: async (c) => void db.confirmations.set(c.paymentId, 'CONFIRMED'),
        markReversed: async (id) => (db.confirmations.has(id) ? (db.confirmations.set(id, 'REVERSED'), true) : false),
      },
    });
  }
}

export class MapCache implements IdempotencyCache {
  store = new Map<string, { requestHash: string; response: StoredResponse }>();
  broken = false;
  async get(m: string, key: string) {
    if (this.broken) return null; // el adaptador real también regresa null si Redis falla
    return this.store.get(`${m}:${key}`) ?? null;
  }
  async set(m: string, key: string, v: { requestHash: string; response: StoredResponse }) {
    if (!this.broken) this.store.set(`${m}:${key}`, v);
  }
}

export const merchants: MerchantDirectory = {
  get: async (id) =>
    ({
      'm-42': { id: 'm-42', name: 'Tienda Norte', feeBps: 350, status: 'ACTIVE' as const, defaultProviderId: 1 },
      'm-99': { id: 'm-99', name: 'Suspendido', feeBps: 350, status: 'SUSPENDED' as const, defaultProviderId: 1 },
    })[id] ?? null,
};

let seq = 0;
export const ids = { next: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}` };
export const clock = { now: () => new Date('2026-12-01T12:00:00Z') };

export function principal(roles: string[] = ['api_client'], merchantId = 'm-42') {
  const { permissionsFor } = require('../../src/shared/auth/permissions');
  return { principal: { subject: 'test', merchantId, roles, permissions: permissionsFor(roles) }, requestId: 'req-test' };
}

export { PaymentLinkStatus };
