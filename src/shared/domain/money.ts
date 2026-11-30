import Decimal from 'decimal.js';
import { DomainError } from './domain-error';

export interface MoneyProps { amount: string; currency: string }

// Far above NUMERIC(20,2), including intermediates. No global Decimal configuration.
const ExactDecimal = Decimal.clone({ precision: 50 });
const MAX_AMOUNT = '999999999999999999.99';
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export class Money {
  private constructor(private readonly value: Decimal, public readonly currency: string) {
    if (value.abs().greaterThan(MAX_AMOUNT)) {
      throw new DomainError('INVALID_MONEY', 'Amount exceeds NUMERIC(20,2) capacity');
    }
    Object.freeze(this);
  }

  static from({ amount, currency }: MoneyProps): Money {
    if (typeof amount !== 'string' || !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(amount)) {
      throw new DomainError('INVALID_MONEY', 'Expected a nonnegative plain decimal with at most two decimal places');
    }
    if (!CURRENCIES.has(currency)) throw new DomainError('INVALID_MONEY', 'Expected an ISO-4217 currency');
    return new Money(new ExactDecimal(amount), currency);
  }

  static zero(currency: string): Money { return Money.from({ amount: '0.00', currency }); }
  add(other: Money): Money { this.assertSameCurrency(other); return new Money(this.value.add(other.value), this.currency); }
  subtract(other: Money): Money { this.assertSameCurrency(other); return new Money(this.value.sub(other.value), this.currency); }
  negate(): Money { return new Money(this.value.negated(), this.currency); }
  isZero(): boolean { return this.value.isZero(); }
  isPositive(): boolean { return this.value.greaterThan(0); }
  isNegative(): boolean { return this.value.lessThan(0); }
  isLessThan(other: Money): boolean { this.assertSameCurrency(other); return this.value.lessThan(other.value); }
  equals(other: Money): boolean { this.assertSameCurrency(other); return this.value.equals(other.value); }
  toString(): string { return this.value.toFixed(2); }
  toJSON(): MoneyProps { return { amount: this.toString(), currency: this.currency }; }
  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) throw new DomainError('CURRENCY_MISMATCH', 'Currencies must match');
  }
}
