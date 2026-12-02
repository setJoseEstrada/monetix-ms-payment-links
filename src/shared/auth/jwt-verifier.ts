import { Inject, Injectable } from '@nestjs/common';
import { JsonWebTokenError, JwtPayload, TokenExpiredError, verify } from 'jsonwebtoken';
import { AppConfig } from '../config/config';
import { AppSecrets } from '../secrets/secrets';
import { APP_CONFIG, APP_SECRETS } from '../infrastructure/tokens';
import { permissionsFor } from './permissions';
import { Principal } from './principal';

export class InvalidTokenError extends Error {}

/**
 * Valida el JWT y lo convierte en Principal.
 *  - Solo RS256: evita `alg: none` y la confusión HS256 con la llave pública.
 *  - El servicio solo tiene la llave PÚBLICA: no puede emitir tokens, solo verificarlos.
 *  - iss, aud y exp obligatorios; 30 s de tolerancia de reloj.
 */
@Injectable()
export class JwtVerifier {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(APP_SECRETS) private readonly secrets: AppSecrets,
  ) {}

  verify(token: string): Principal {
    let payload: JwtPayload;
    try {
      payload = verify(token, this.secrets.jwtPublicKey, {
        algorithms: ['RS256'],
        issuer: this.config.jwt.issuer,
        audience: this.config.jwt.audience,
        clockTolerance: 30,
        complete: false,
      }) as JwtPayload;
    } catch (e) {
      if (e instanceof TokenExpiredError) throw new InvalidTokenError('Token expirado');
      if (e instanceof JsonWebTokenError) throw new InvalidTokenError('Token inválido');
      throw e;
    }

    if (typeof payload.exp !== 'number') throw new InvalidTokenError('El token debe expirar');
    const merchantId = payload.merchant_id;
    const roles = payload.roles;
    if (typeof payload.sub !== 'string' || typeof merchantId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(merchantId)) {
      throw new InvalidTokenError('Claims sub/merchant_id inválidos');
    }
    if (!Array.isArray(roles) || roles.some((r) => typeof r !== 'string')) {
      throw new InvalidTokenError('Claim roles inválido');
    }
    return { subject: payload.sub, merchantId, roles, permissions: permissionsFor(roles) };
  }
}
