import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { childTraceparent } from '../observability/trace-context';
import { Permission } from './permissions';
import { RequestContext } from './principal';

export const IS_PUBLIC = 'isPublic';
export const REQUIRED_PERMISSIONS = 'requiredPermissions';

/** Seguro por defecto: todo endpoint exige JWT salvo los marcados con @Public(). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const RequirePermissions = (...permissions: Permission[]) => SetMetadata(REQUIRED_PERMISSIONS, permissions);

/** Inyecta el contexto (principal + requestId) en el handler. */
export const Ctx = createParamDecorator((_: unknown, context: ExecutionContext): RequestContext => {
  const req = context.switchToHttp().getRequest();
  return { principal: req.principal, requestId: String(req.id ?? ''), traceparent: childTraceparent(req.headers?.traceparent) };
});
