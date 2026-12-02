import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard, PermissionsGuard, RateLimitGuard } from './guards';
import { JwtVerifier } from './jwt-verifier';

/** Los guards globales se ejecutan en el orden en que se registran. */
@Module({
  providers: [
    JwtVerifier,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
  ],
  exports: [JwtVerifier],
})
export class AuthModule {}
