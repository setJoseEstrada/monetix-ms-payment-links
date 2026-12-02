import { Inject, Injectable } from '@nestjs/common';
import { AppConfig } from '../../../shared/config/config';
import { AppSecrets } from '../../../shared/secrets/secrets';
import { APP_CONFIG, APP_SECRETS } from '../../../shared/infrastructure/tokens';
import { Money } from '../../../shared/domain/money';
import { AcquirerPort, AcquirerTechnicalError, AcquirerTimeoutError, ChargeResult } from '../../application/ports';

/**
 * Adquirente simulado (el caso no pide uno real). Se controla con cardTokens "mágicos",
 * como las tarjetas de prueba de los procesadores:
 *
 *   tok_approve               aprueba
 *   tok_decline               rechaza (fondos insuficientes)
 *   tok_timeout               no responde antes del timeout y NO cobró
 *   tok_timeout_late_approve  no responde antes del timeout pero SÍ cobró (el peor caso)
 *   tok_error                 responde 500
 *   cualquier otro tok_*      aprueba
 *
 * Para pruebas: failNextReversals(n) hace fallar los siguientes n reversos.
 */
@Injectable()
export class SimulatedAcquirer implements AcquirerPort {
  /** Cargos que el "banco" tiene registrados. Permite verificar que un reverso sí deshizo el cargo. */
  readonly captured = new Map<string, number>();
  readonly calls = { charge: 0, reverse: 0, void: 0 };
  private reversalFailures = 0;
  private voidFailures = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(APP_SECRETS) private readonly secrets: AppSecrets,
  ) {}

  failNextReversals(n: number) { this.reversalFailures = n; }
  failNextVoids(n: number) { this.voidFailures = n; }

  async charge(input: { paymentId: string; amount: Money; cardToken: string }): Promise<ChargeResult> {
    this.calls.charge++;
    if (!this.secrets.acquirerApiKey) throw new AcquirerTechnicalError('Sin credencial del adquirente');
    const timeoutMs = this.config.acquirerTimeoutMs;

    const work = async (): Promise<ChargeResult> => {
      switch (input.cardToken) {
        case 'tok_decline':
          return { outcome: 'DECLINED', reason: 'insufficient_funds', responseCode: '51' };
        case 'tok_error':
          throw new AcquirerTechnicalError('Adquirente respondió 500');
        case 'tok_timeout':
          await sleep(timeoutMs + 1_000);
          return { outcome: 'DECLINED', reason: 'never_seen', responseCode: '91' };
        case 'tok_timeout_late_approve':
          this.captured.set(input.paymentId, input.amount.amountMinor); // el banco SÍ cobró
          await sleep(timeoutMs + 1_000);
          return approved(input.paymentId);
        default:
          this.captured.set(input.paymentId, input.amount.amountMinor);
          return approved(input.paymentId);
      }
    };

    return withTimeout(work(), timeoutMs);
  }

  async reverse(input: { paymentId: string }): Promise<void> {
    this.calls.reverse++;
    if (this.reversalFailures > 0) {
      this.reversalFailures--;
      throw new AcquirerTechnicalError('Reverso rechazado temporalmente');
    }
    this.captured.delete(input.paymentId); // idempotente: si no había cargo, no pasa nada
  }

  async void(input: { paymentId: string; acquirerRef: string }): Promise<void> {
    this.calls.void++;
    if (this.voidFailures > 0) {
      this.voidFailures--;
      throw new AcquirerTechnicalError('Void rechazado temporalmente');
    }
    this.captured.delete(input.paymentId);
  }
}

/** Respuesta estilo ISO 8583: campo 39 = '00' (aprobado), campo 38 = código de autorización de 6 caracteres. */
function approved(paymentId: string): ChargeResult {
  const authorizationCode = paymentId.replace(/-/g, '').slice(0, 6).toUpperCase();
  return { outcome: 'APPROVED', acquirerRef: `acq_${paymentId.slice(0, 8)}`, authorizationCode, responseCode: '00' };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms).unref());
}

/** Si la promesa no termina en `ms`, se rechaza con AcquirerTimeoutError. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AcquirerTimeoutError(`Sin respuesta del adquirente en ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
