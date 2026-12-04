import { Money } from '../../src/shared/domain/money';

describe('Money', () => {
  it('rechaza decimales: el monto siempre es un entero de centavos', () => {
    expect(() => Money.of(150.5, 'MXN')).toThrow();
    expect(() => Money.of(0.1 + 0.2, 'MXN')).toThrow();
  });

  it('rechaza negativos, monedas no soportadas y montos fuera de rango', () => {
    expect(() => Money.of(-1, 'MXN')).toThrow();
    expect(() => Money.of(100, 'BTC')).toThrow();
    expect(() => Money.of(Number.MAX_SAFE_INTEGER, 'MXN')).toThrow();
  });

  it('calcula la comisión en puntos base sin flotantes (3.5 % de 150.00 = 5.25)', () => {
    expect(Money.of(15000, 'MXN').percentage(350).amountMinor).toBe(525);
  });

  it('redondeo bancario: .5 va al par más cercano', () => {
    // 50 * 1 % = 0.5 -> 0 (par) ; 150 * 1 % = 1.5 -> 2 (par)
    expect(Money.of(50, 'MXN').percentage(100).amountMinor).toBe(0);
    expect(Money.of(150, 'MXN').percentage(100).amountMinor).toBe(2);
    expect(Money.of(250, 'MXN').percentage(100).amountMinor).toBe(2);
  });

  it('neto = bruto - comisión, y no mezcla monedas', () => {
    const gross = Money.of(10_000, 'MXN');
    expect(gross.minus(gross.percentage(290)).amountMinor).toBe(9_710);
    expect(() => gross.minus(Money.of(1, 'USD'))).toThrow();
  });
});
