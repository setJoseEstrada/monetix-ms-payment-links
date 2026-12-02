import { ValidationError } from './errors';

export const SUPPORTED_CURRENCIES = ['MXN', 'USD'] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

/** Límite de un cobro: 10 millones en unidades mayores. Muy por debajo de Number.MAX_SAFE_INTEGER. */
export const MAX_AMOUNT_MINOR = 1_000_000_000;

/**
 * Value Object de dinero. Siempre en unidades menores (centavos) y enteros.
 * Nunca float: 0.1 + 0.2 !== 0.3. Las operaciones de porcentaje usan BigInt.
 */
export class Money {
  private constructor(
    readonly amountMinor: number,
    readonly currency: Currency,
  ) {}

  static of(amountMinor: number, currency: string): Money {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0 || amountMinor > MAX_AMOUNT_MINOR) {
      throw new ValidationError('El monto debe ser un entero de centavos entre 0 y el máximo permitido');
    }
    if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(currency)) {
      throw new ValidationError(`Moneda no soportada: ${currency}`);
    }
    return new Money(amountMinor, currency as Currency);
  }

  /**
   * Comisión en puntos base (350 = 3.50 %), con redondeo bancario (half-even)
   * para que el redondeo no favorezca sistemáticamente a nadie.
   */
  percentage(basisPoints: number): Money {
    const product = BigInt(this.amountMinor) * BigInt(basisPoints);
    const quotient = product / 10_000n;
    const remainder = product % 10_000n;
    let rounded = quotient;
    if (remainder * 2n > 10_000n || (remainder * 2n === 10_000n && quotient % 2n === 1n)) {
      rounded = quotient + 1n;
    }
    return new Money(Number(rounded), this.currency);
  }

  minus(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.of(this.amountMinor - other.amountMinor, this.currency);
  }

  equals(other: Money): boolean {
    return this.amountMinor === other.amountMinor && this.currency === other.currency;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) throw new ValidationError('Monedas distintas');
  }
}
