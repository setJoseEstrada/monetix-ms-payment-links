import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import Redis from 'ioredis';
import { AppConfig } from '../config/config';
import { APP_CONFIG, REDIS } from '../infrastructure/tokens';
import { IS_PUBLIC, REQUIRED_PERMISSIONS } from './decorators';
import { InvalidTokenError, JwtVerifier } from './jwt-verifier';
import { Permission } from './permissions';
import { Principal } from './principal';

/**
 * Cadena de guards (patrón Chain of Responsibility de NestJS):
 *   AuthGuard (¿quién eres?) -> PermissionsGuard (¿puedes?) -> RateLimitGuard (¿cuánto?)
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly verifier: JwtVerifier,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Falta el token Bearer');
    try {
      req.principal = this.verifier.verify(header.slice(7));
      return true;
    } catch (e) {
      // Mensaje genérico hacia afuera: no ayudamos a quien prueba tokens.
      if (e instanceof InvalidTokenError) throw new UnauthorizedException('Token inválido o expirado');
      throw e;
    }
  }
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const required = this.reflector.getAllAndOverride<Permission[]>(REQUIRED_PERMISSIONS, [
      context.getHandler(),
      context.getClass(),
    ]);
    // Sin @RequirePermissions = denegado. Olvidar el decorador no abre el endpoint.
    if (!required || required.length === 0) throw new ForbiddenException('Endpoint sin permisos declarados');
    const principal: Principal = context.switchToHttp().getRequest().principal;
    const missing = required.filter((p) => !principal.permissions.has(p));
    if (missing.length > 0) throw new ForbiddenException(`Permiso requerido: ${missing.join(', ')}`);
    return true;
  }
}

/**
 * Límite por comercio con ventana fija de 1 minuto en Redis (INCR + EXPIRE).
 * Frena card testing y abuso. Si Redis cae, se deja pasar (fail-open) y se registra:
 * preferimos no tirar los cobros por una dependencia de protección.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const http = context.switchToHttp();
    const principal: Principal = http.getRequest().principal;
    const res = http.getResponse();
    const limit = this.config.rateLimitPerMin;
    const window = Math.floor(Date.now() / 60_000);
    const key = `rl:${principal.merchantId}:${window}`;

    let count: number;
    try {
      const results = await this.redis.multi().incr(key).expire(key, 60).exec();
      count = Number(results?.[0]?.[1] ?? 0);
    } catch (e) {
      this.logger.warn(`Rate limit sin Redis (fail-open): ${(e as Error).message}`);
      return true;
    }
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - count)));
    if (count > limit) {
      res.setHeader('Retry-After', String(60 - (Math.floor(Date.now() / 1000) % 60)));
      throw new HttpException({ error: 'RATE_LIMITED', message: 'Demasiadas peticiones' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
