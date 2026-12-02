import { Type } from 'class-transformer';
import {
  IsEmail, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';
import { MAX_AMOUNT_MINOR, SUPPORTED_CURRENCIES } from '../../../shared/domain/money';
import { PaymentLinkStatus } from '../../domain/payment-link';

/**
 * Contrato de entrada. Con `whitelist + forbidNonWhitelisted`, cualquier campo que no esté
 * aquí (pan, cvv, expiry...) hace que la petición se rechace con 400. Así la API
 * no puede recibir datos de tarjeta aunque alguien los mande por error.
 */
export class CreatePaymentDto {
  @IsString() @Matches(/^[a-z0-9-]{1,40}$/)
  merchantId: string;

  /** Centavos, entero. 150.00 MXN = 15000. */
  @IsInt() @Min(1) @Max(MAX_AMOUNT_MINOR)
  amount: number;

  @IsIn(SUPPORTED_CURRENCIES)
  currency: string;

  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[A-Za-z0-9._:-]+$/)
  reference: string;

  /** Token del vault/procesador. Nunca un PAN: el formato no admite 13-19 dígitos. */
  @IsString() @Matches(/^tok_[A-Za-z0-9_]{3,64}$/)
  cardToken: string;

  @IsOptional() @IsUUID('4')
  paymentLinkId?: string;
}

export class CustomerDto {
  @IsOptional() @IsEmail() @MaxLength(254)
  email?: string;

  /** E.164: +525512345678 */
  @IsOptional() @Matches(/^\+[1-9][0-9]{7,14}$/)
  telephone?: string;
}

export const CHANNELS = ['SMS', 'EMAIL', 'WHATSAPP'] as const;

export class DispatchDto {
  @IsIn(CHANNELS)
  channel: string;

  @IsString() @MinLength(3) @MaxLength(254)
  recipient: string;
}

export class CreatePaymentLinkDto {
  @IsInt() @Min(1) @Max(MAX_AMOUNT_MINOR)
  amount: number;

  @IsIn(SUPPORTED_CURRENCIES)
  currency: string;

  @IsString() @MinLength(1) @MaxLength(140)
  description: string;

  /** Entre 5 minutos y 30 días. */
  @IsInt() @Min(5) @Max(43_200)
  expiresInMinutes: number;

  /** Datos libres del comercio (número de pedido, etc.). No es lugar para datos de tarjeta. */
  @IsOptional() @IsObject()
  additionalInfo?: Record<string, unknown>;

  @IsOptional() @ValidateNested() @Type(() => CustomerDto)
  customer?: CustomerDto;

  @IsOptional() @ValidateNested() @Type(() => DispatchDto)
  dispatch?: DispatchDto;
}

export class ListQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit: number = 20;

  @IsOptional() @IsIn(Object.values(PaymentLinkStatus))
  status?: PaymentLinkStatus;
}
